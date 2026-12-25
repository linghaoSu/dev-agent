import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type {
  DiffFile,
  DiffSnapshot,
  NormalizedReviewView,
  NormalizedUnit,
  UnitRisk,
  UnitRole,
  UnitTrace,
  VerifiedEvidence,
} from "@ci-agent/shared";

import { Icon } from "./icons.tsx";
import { tip } from "./Tooltip.tsx";
import { useMediaQuery } from "./layout.ts";
import { assessmentOf, filePath, needsAttention, type Depth, type ReviewIndex } from "./model.ts";
import { unitSearch } from "./navigation.ts";
import {
  CHAIN_VISIBLE,
  RISK_LABELS,
  ROLE_LABELS,
  ASSESSMENT_TAGS,
  VERDICT_LABELS,
  chainOf,
  circledNumber,
  entryUnitIds,
  decisionsOf,
  dependencyGraph,
  edgePath,
  imageFormat,
  layoutDependencyGraph,
  orderedUnits,
  overviewStats,
  previewSides,
  readingStep,
  readsOutsideIn,
  roleOf,
  unitMapRow,
} from "./readability.ts";

/**
 * The §15 readability pieces (docs/design/review-view-design.md §15.1–§15.2):
 * tags, the chain bar, trace / pseudocode / risk cards, the overview page,
 * the diff-first guide card and side notes, and binary image previews.
 */

type EvidenceProps = { evidenceById: Map<string, VerifiedEvidence>; onOpenEvidence: (id: string) => void };

// ---------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------

export function RoleTag({ role }: { role: UnitRole }) {
  return <span className={`rv-role-tag rv-role-${role}`}>{ROLE_LABELS[role]}</span>;
}

/**
 * §18.12.5: the agent's self-assessment of the unit, 未自评 or 生成. `clean`
 * is neutral — no green, no tick — so it never reads as "passed".
 */
export function AssessmentTag({ unit, short = false }: { unit: NormalizedUnit; short?: boolean }) {
  const key = assessmentOf(unit);
  const words = ASSESSMENT_TAGS[key];
  const hint = short && words.short !== words.full ? tip(words.full) : {};
  return (
    <span className={`rv-tier-tag rv-assess rv-assess-${key}`} data-assessment={key} {...hint}>
      {key === "generated" ? <Icon name="lock" /> : null}
      {short ? words.short : words.full}
    </span>
  );
}

export function RiskTags({ risks, evidenceById, onOpenEvidence }: { risks: UnitRisk[] | undefined } & EvidenceProps) {
  if (!risks?.length) return null;
  return (
    <span className="rv-risk-tags">
      {risks.map((risk) => {
        const labels = risk.evidenceIds.map((id) => evidenceById.get(id)?.label).filter(Boolean).join("、");
        return (
          <button
            className={`rv-risk-tag rv-risk-${risk.kind}`}
            key={`${risk.kind}-${risk.note}`}
            onClick={() => risk.evidenceIds[0] && onOpenEvidence(risk.evidenceIds[0])}
            {...tip(`${risk.note}${labels ? `（证据：${labels}）` : ""}`)}
            type="button"
          >
            <Icon name={risk.kind === "race" ? "split" : risk.kind === "perf" ? "refresh" : risk.kind === "breaking" ? "warning" : "diamond"} />
            {RISK_LABELS[risk.kind]}
          </button>
        );
      })}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Unit page: chain bar, trace, pseudocode
// ---------------------------------------------------------------------------

function ChainLinks({ units, numbers, depth }: { units: NormalizedUnit[]; numbers: Map<string, number>; depth: Depth }) {
  const [open, setOpen] = useState(false);
  const shown = open ? units : units.slice(0, CHAIN_VISIBLE);
  return (
    <>
      {shown.map((unit) => (
        <Link className="rv-chain-link" key={unit.unitId} title={unit.title} to={unitSearch(unit.unitId, depth)}>
          <span className="rv-chain-number">{numbers.get(unit.unitId)}</span>
          {unit.title}
        </Link>
      ))}
      {units.length > CHAIN_VISIBLE && !open ? (
        <button className="rv-text-button" onClick={() => setOpen(true)} type="button">
          另有 {units.length - CHAIN_VISIBLE} 个
        </button>
      ) : null}
    </>
  );
}

/** §18.15: the small outlined「入口」tag of an entry unit or group. */
export function EntryTag({ title = "入口：从这里开始读，再顺着它调用的单元往里走" }: { title?: string }) {
  return (
    <span className="rv-entry-tag" title={title}>
      入口
    </span>
  );
}

/**
 * §15.1.3: one hop each way; nothing when the unit has neither. §18.15: an
 * outside-in view says where the reader comes from and where to go next,
 * marks an entry and adds the unit's step on its group's reading path.
 */
export function ChainBar({ unit, content, numbers, depth }: { unit: NormalizedUnit; content: NormalizedReviewView; numbers: Map<string, number>; depth: Depth }) {
  const chain = chainOf(unit, content);
  const outsideIn = readsOutsideIn(content);
  const entry = outsideIn && entryUnitIds(content).has(unit.unitId);
  const step = outsideIn ? readingStep(unit, content) : null;
  if (chain.upstream.length === 0 && chain.downstream.length === 0 && !step) return null;
  if (!outsideIn) {
    return (
      <nav aria-label="单元链路" className="rv-chain-bar">
        {chain.upstream.length > 0 ? (
          <>
            <span className="rv-chain-label">上游</span>
            <ChainLinks depth={depth} numbers={numbers} units={chain.upstream} />
            <Icon name="arrow" />
          </>
        ) : null}
        <span className="rv-chain-self">本单元</span>
        {chain.downstream.length > 0 ? (
          <>
            <Icon name="arrow" />
            <span className="rv-chain-label">下游</span>
            <ChainLinks depth={depth} numbers={numbers} units={chain.downstream} />
          </>
        ) : null}
      </nav>
    );
  }
  return (
    <nav aria-label="阅读路径" className="rv-chain-bar">
      {chain.upstream.length > 0 ? (
        <>
          <span className="rv-chain-label">从</span>
          <ChainLinks depth={depth} numbers={numbers} units={chain.upstream} />
          <span className="rv-chain-label">进入</span>
          <Icon name="arrow" />
        </>
      ) : entry ? (
        <EntryTag />
      ) : null}
      <span className="rv-chain-self">本单元</span>
      {chain.downstream.length > 0 ? (
        <>
          <Icon name="arrow" />
          <span className="rv-chain-label">接着看</span>
          <ChainLinks depth={depth} numbers={numbers} units={chain.downstream} />
        </>
      ) : null}
      {step ? (
        <span className="rv-chain-step" title="本组按阅读路径的第几步">
          阅读路径 {step.step} / {step.total}
        </span>
      ) : null}
    </nav>
  );
}

/**
 * §18.15 V22: the unit's files fall apart on the code index. A warning, not
 * a verdict — the index cannot see links made through strings, configuration
 * or the DOM — so it can be dismissed for this page.
 */
export function IslandsNotice({ islands, onOpenFile }: { islands: string[][]; onOpenFile: (path: string) => void }) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed || islands.length < 2) return null;
  return (
    <div className="rv-islands" role="note">
      <Icon name="warning" />
      <span className="rv-islands-copy">
        这个单元里有 {islands.length} 处文件在代码里没找到相互调用或引用：
        {islands.map((island, at) => (
          <span key={island.join("\n")}>
            {at > 0 ? <span className="rv-islands-sep"> ｜ </span> : null}
            {island.map((path, position) => (
              <span key={path}>
                {position > 0 ? " · " : null}
                <button className="rv-islands-file" onClick={() => onOpenFile(path)} title={path} type="button">
                  {path.split("/").pop()}
                </button>
              </span>
            ))}
          </span>
        ))}
        。读的时候留意它们是不是同一件事。
      </span>
      <button aria-label="关闭提示" className="rv-islands-dismiss" onClick={() => setDismissed(true)} type="button">
        <Icon name="close" />
      </button>
    </div>
  );
}

/** §15.1.6: the agent's walk of one input through both paths; the diverging step links to its pinned line. */
export function TraceCard({ trace, evidenceById, onJump }: { trace: UnitTrace; evidenceById: Map<string, VerifiedEvidence>; onJump: (path: string, line: number) => void }) {
  const pin = evidenceById.get(trace.evidenceId);
  const pinPath = pin?.kind === "source" ? pin.path : undefined;
  const pinLine = pin?.kind === "source" ? (pin.anchor?.newLine ?? pin.startLine) : undefined;
  return (
    <section className="rv-card rv-trace-card">
      <div className="rv-card-heading">
        <h2>执行轨迹</h2>
        <span className="rv-small rv-faint">agent 推演 · 未经服务端核实</span>
      </div>
      <p className="rv-trace-input">{trace.input}</p>
      <div className="rv-trace-table" role="table">
        <div className="rv-trace-row rv-trace-head" role="row">
          <span role="columnheader">改动前</span>
          <span role="columnheader">改动后</span>
        </div>
        {trace.steps.map((step, index) => (
          <div className={step.diverges ? "rv-trace-row rv-diverges" : "rv-trace-row"} key={index} role="row">
            <span role="cell">
              <span className="rv-trace-step">{index + 1}</span>
              {step.before ?? "—"}
            </span>
            <span role="cell">
              <span className="rv-trace-step">{index + 1}</span>
              {step.after ?? "—"}
              {step.diverges && pinPath && pinLine ? (
                <button className="rv-trace-pin" onClick={() => onJump(pinPath, pinLine)} type="button">
                  <Icon name="source" />
                  {pinPath.split("/").pop()}:{pinLine}
                </button>
              ) : null}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

export function PseudocodeCard({ text }: { text: string }) {
  return (
    <section className="rv-card rv-pseudocode-card">
      <div className="rv-card-heading">
        <h2>伪代码</h2>
        <span className="rv-small rv-faint">agent 整理</span>
      </div>
      <pre>{text}</pre>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Reading order chain (overview and guide)
// ---------------------------------------------------------------------------

export function ReadingOrderChain({
  units,
  numbers,
  renderItem,
}: {
  units: NormalizedUnit[];
  numbers: Map<string, number>;
  renderItem: (unit: NormalizedUnit, label: ReactNode) => ReactNode;
}) {
  return (
    <ol className="rv-order-chain">
      {units.map((unit, position) => (
        <li key={unit.unitId}>
          {renderItem(
            unit,
            <>
              <span className="rv-order-number">{circledNumber(numbers.get(unit.unitId) ?? position + 1)}</span>
              {unit.title}
            </>,
          )}
          {position < units.length - 1 ? <Icon name="arrow" /> : null}
        </li>
      ))}
    </ol>
  );
}

// ---------------------------------------------------------------------------
// Coverage (§15.2.4)
// ---------------------------------------------------------------------------

const UNASSIGNED_REASONS = { binary: "二进制", renamed: "纯重命名", mode: "只改权限", no_hunks: "无差异内容" } as const;

export function CoverageList({ content, mergeRequestWebUrl }: { content: NormalizedReviewView; mergeRequestWebUrl: string }) {
  const coverage = content.coverage;
  const unassigned = coverage?.unassignedFiles ?? [];
  const truncated = coverage?.truncatedFiles ?? [];
  if (unassigned.length === 0 && truncated.length === 0) {
    return <p className="rv-small rv-muted">所有文件都已纳入单元，没有被截断的文件。</p>;
  }
  const diffUrl = `${mergeRequestWebUrl.replace(/\/$/, "")}/diffs`;
  return (
    <ul className="rv-coverage-list">
      {unassigned.map((file) => (
        <li key={file.fileId}>
          <Icon name="file" />
          <code>{file.path}</code>
          <span className="rv-mini-badge">{UNASSIGNED_REASONS[file.reason]}</span>
          <a href={diffUrl} rel="noopener noreferrer" target="_blank">
            在 GitLab 查看 <Icon name="external" />
          </a>
        </li>
      ))}
      {truncated.map((file) => (
        <li key={file.fileId}>
          <Icon name="warning" />
          <code>{file.path}</code>
          <span className="rv-mini-badge rv-truncated-badge">截断</span>
          <span className="rv-small rv-muted">另有 {file.omittedLines} 行改动不在视图里</span>
          <a href={diffUrl} rel="noopener noreferrer" target="_blank">
            在 GitLab 查看 <Icon name="external" />
          </a>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// Overview page (§15.2)
// ---------------------------------------------------------------------------

/** ≤ 1100 px the overview table drops 结论 / 风险 and its 自评 tags lose the「agent：」prefix (full words in the tooltip); matches styles.css. */
export const UNIT_MAP_COMPACT_QUERY = "(max-width: 1100px)";

export function UnitMap({ content, diff, index, numbers, depth, ...evidence }: { content: NormalizedReviewView; diff: DiffSnapshot; index: ReviewIndex; numbers: Map<string, number>; depth: Depth } & EvidenceProps) {
  const compact = useMediaQuery(UNIT_MAP_COMPACT_QUERY);
  const ordered = orderedUnits(content);
  const entries = entryUnitIds(content);
  const multiGroup = (content.groups?.length ?? 0) > 1;
  const sections = multiGroup
    ? content.groups.map((group) => ({ key: group.groupId, title: group.title, units: ordered.filter((unit) => unit.groupId === group.groupId) })).filter((section) => section.units.length > 0)
    : [{ key: "all", title: "", units: ordered }];
  return (
    <div className="rv-unit-map" role="table">
      <div className="rv-unit-map-row rv-unit-map-head" role="row">
        <span role="columnheader">序号</span>
        <span role="columnheader">单元</span>
        <span role="columnheader">角色</span>
        <span role="columnheader">自评</span>
        <span role="columnheader">改动量</span>
        <span role="columnheader">文件</span>
        <span role="columnheader">结论</span>
        <span role="columnheader">风险</span>
      </div>
      {sections.map((section) => (
        <div key={section.key} role="rowgroup">
          {section.title ? (
            <div className="rv-unit-map-group" role="row">
              <span role="cell">{section.title}</span>
            </div>
          ) : null}
          {section.units.map((unit) => {
            const row = unitMapRow(unit, numbers.get(unit.unitId) ?? 0, index, diff);
            return (
              <div className="rv-unit-map-row" key={unit.unitId} role="row">
                <span className="rv-faint" role="cell">{row.number}</span>
                <span role="cell">
                  {entries.has(unit.unitId) ? <EntryTag /> : null}
                  <Link to={unitSearch(unit.unitId, depth)}>{unit.title}</Link>
                </span>
                <span role="cell">
                  <RoleTag role={roleOf(unit)} />
                </span>
                <span role="cell">
                  <AssessmentTag short={compact} unit={unit} />
                </span>
                <span className="rv-mono" role="cell">
                  {row.additions === null ? (
                    <span className="rv-faint" title="改动行按需加载，暂时无法统计">—</span>
                  ) : (
                    <>
                      <span className="rv-ok">+{row.additions}</span> <span className="rv-danger">−{row.deletions}</span>
                    </>
                  )}
                </span>
                <span role="cell" title={row.paths.join("\n")}>
                  {row.paths.length}
                </span>
                <span role="cell">{VERDICT_LABELS[unit.suggestion.verdict]}</span>
                <span role="cell">
                  <RiskTags risks={unit.risks} {...evidence} />
                </span>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

const NODE_WIDTH = 212;
const NODE_HEIGHT = 56;
const RANK_GAP = 56;
const NODE_GAP = 20;

/** §15.2.3: units that take part in a dependency, laid out left to right by dagre; role by outline. */
export function DependencyGraphView({ content, depth }: { content: NormalizedReviewView; depth: Depth }) {
  const graph = dependencyGraph(content);
  const outsideIn = readsOutsideIn(content);
  const entries = entryUnitIds(content);
  if (graph.nodes.length === 0) {
    return <p className="rv-small rv-muted">单元之间没有声明依赖。</p>;
  }
  const layout = layoutDependencyGraph(graph, { nodeWidth: NODE_WIDTH, nodeHeight: NODE_HEIGHT, rankGap: RANK_GAP, nodeGap: NODE_GAP });
  const { width, height } = layout;
  const position = layout.nodes;
  return (
    <figure className="rv-dep-graph">
      <div className="rv-dep-graph-scroll">
        <svg aria-label={`依赖小图：${graph.nodes.length} 个单元、${graph.edges.length} 条依赖`} height={height} role="img" viewBox={`0 0 ${width} ${height}`} width={width}>
          <defs>
            <marker id="rv-dep-arrow" markerHeight="7" markerWidth="7" orient="auto" refX="6" refY="3.5">
              <path className="rv-dep-arrow" d="M0 0 7 3.5 0 7z" />
            </marker>
          </defs>
          {layout.edges.map((edge) => (
            <path className="rv-dep-edge" d={edgePath(edge.route)} key={`${edge.from}-${edge.to}`} markerEnd="url(#rv-dep-arrow)" />
          ))}
          {graph.nodes.map((node) => {
            const at = position.get(node.unit.unitId)!;
            const role = roleOf(node.unit);
            return (
              <a href={unitSearch(node.unit.unitId, depth)} key={node.unit.unitId}>
                <title>{`${node.number} ${node.unit.title}（${ROLE_LABELS[role]}）`}</title>
                <rect className={`rv-dep-node rv-role-${role}`} height={NODE_HEIGHT} rx="6" width={NODE_WIDTH} x={at.x} y={at.y} />
                <foreignObject height={NODE_HEIGHT} width={NODE_WIDTH} x={at.x} y={at.y}>
                  <div className="rv-dep-label">
                    <span className="rv-faint">{node.number}</span>
                    {entries.has(node.unit.unitId) ? <EntryTag /> : null}
                    <span>{node.unit.title}</span>
                  </div>
                </foreignObject>
              </a>
            );
          })}
        </svg>
      </div>
      <figcaption>
        <span className="rv-dep-legend rv-role-core">核心</span>
        <span className="rv-dep-legend rv-role-wiring">接线</span>
        <span className="rv-dep-legend rv-role-mechanical">机械</span>
        <span>{outsideIn ? "箭头从调用方指向被调用方：从入口往里读" : "箭头指向依赖它的下游单元"}</span>
        {graph.isolated > 0 ? <span>另有 {graph.isolated} 个单元没有声明依赖</span> : null}
      </figcaption>
    </figure>
  );
}

export function OverviewPage({
  content,
  diff,
  index,
  numbers,
  depth,
  mergeRequestWebUrl,
  intentFooter,
  previous,
  newDiagnostics,
  groupLevel,
  routes,
  i18n,
  ...evidence
}: {
  content: NormalizedReviewView;
  diff: DiffSnapshot;
  index: ReviewIndex;
  numbers: Map<string, number>;
  depth: Depth;
  mergeRequestWebUrl: string;
  /** §15.4: the token line under the stats (C2). */
  intentFooter?: ReactNode;
  /** §15.3.2: the「上一版建议」card (C2). */
  previous?: ReactNode;
  /** §18.8.4:「本次新增 N 个编译问题」, above the unit map. */
  newDiagnostics?: ReactNode;
  /**
   * §18.13.1: a view with several groups shows its group graph and group map
   * here, right under the intent card, instead of the flat unit map, unit
   * graph and reading-order chain (those move to each group's page).
   */
  groupLevel?: ReactNode;
  /** §18.5 ④: the「路由与权限」section, after the group / unit maps and before the uncovered changes. */
  routes?: ReactNode;
  /** Static i18n check section, after routes and before uncovered changes. */
  i18n?: ReactNode;
} & EvidenceProps) {
  const stats = overviewStats(content.units);
  const ordered = orderedUnits(content);
  const files = new Set(diff.files.map((file) => file.fileId)).size;
  return (
    <div className="rv-overview">
      {/* §18.13.1: with groups, a tighter card so the group graph starts on the first screen. */}
      <section className={groupLevel ? "rv-card rv-overview-intent rv-overview-compact" : "rv-card rv-overview-intent"}>
        <div className="rv-card-heading">
          <h1>这次改动做什么</h1>
          <span className="rv-small rv-faint">
            {files} 个文件 · {content.units.length} 个单元
          </span>
        </div>
        <p className="rv-overview-lead">{content.intent ?? content.batch.summary}</p>
        {content.linkedIssues?.length ? (
          <p className="rv-linked-issues">
            {content.linkedIssues.map((issue) => (
              <a href={issue.webUrl ?? undefined} key={issue.iid} rel="noopener noreferrer" target="_blank">
                #{issue.iid} {issue.title}
              </a>
            ))}
          </p>
        ) : null}
        <dl className="rv-overview-stats">
          <div>
            <dt>{ASSESSMENT_TAGS.defect.full}</dt>
            <dd>{stats.defect}</dd>
          </div>
          <div>
            <dt>{ASSESSMENT_TAGS.concern.full}</dt>
            <dd>{stats.concern}</dd>
          </div>
          <div>
            <dt>{ASSESSMENT_TAGS.clean.full}</dt>
            <dd>{stats.clean}</dd>
          </div>
          <div>
            <dt>未自评</dt>
            <dd>{stats.unassessed}</dd>
          </div>
          <div>
            <dt>风险</dt>
            <dd>{stats.risks}</dd>
          </div>
        </dl>
        <p className="rv-small rv-faint rv-assess-note">自评只代表 agent 对自己结论的把握，每个单元都要看。</p>
        {intentFooter}
      </section>
      {groupLevel}
      {previous}
      {content.splitRationale ? (
        <section className="rv-card">
          <div className="rv-card-heading">
            <h2>为什么这样拆</h2>
          </div>
          <p className="rv-narrative">{content.splitRationale}</p>
        </section>
      ) : null}
      {newDiagnostics}
      {groupLevel ? null : (
        <>
      <section className="rv-overview-section">
        <div className="rv-section-heading">
          <h2>单元地图</h2>
          <span className="rv-small rv-faint">按阅读顺序 · 点击单元继续审查</span>
        </div>
        <UnitMap content={content} depth={depth} diff={diff} index={index} numbers={numbers} {...evidence} />
      </section>
      <section className="rv-overview-section">
        <div className="rv-section-heading">
          <h2>依赖小图</h2>
        </div>
        <DependencyGraphView content={content} depth={depth} />
      </section>
      <section className="rv-overview-section">
        <div className="rv-section-heading">
          <h2>推荐阅读顺序</h2>
        </div>
        <ReadingOrderChain numbers={numbers} renderItem={(unit, label) => <Link to={unitSearch(unit.unitId, depth)}>{label}</Link>} units={ordered} />
      </section>
        </>
      )}
      {routes}
      {i18n}
      <section className="rv-overview-section">
        <div className="rv-section-heading">
          <h2>未纳入单元的修改</h2>
        </div>
        <CoverageList content={content} mergeRequestWebUrl={mergeRequestWebUrl} />
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Diff-first page (§15.1.5)
// ---------------------------------------------------------------------------

export function GuideCard({
  content,
  numbers,
  stats,
  mergeRequestWebUrl,
  onGoToUnit,
  footer,
  previous,
}: {
  content: NormalizedReviewView;
  numbers: Map<string, number>;
  stats: string;
  mergeRequestWebUrl: string;
  onGoToUnit: (unitId: string) => void;
  footer: ReactNode;
  /** §15.3.2: the「上一版建议」row (C2). */
  previous?: ReactNode;
}) {
  const decisions = decisionsOf(content);
  const unassigned = (content.coverage?.unassignedFiles.length ?? 0) + (content.coverage?.truncatedFiles.length ?? 0);
  return (
    <section aria-label="导读" className="rv-card rv-guide-card">
      <div className="rv-card-heading">
        <h1>{content.batch.title}</h1>
        <span className="rv-small rv-faint">{stats}</span>
      </div>
      <p className="rv-overview-lead">{content.intent ?? content.batch.summary}</p>
      <div className="rv-guide-row">
        <span className="rv-guide-label">阅读顺序</span>
        <ReadingOrderChain
          numbers={numbers}
          renderItem={(unit, label) => (
            <button className="rv-text-button" onClick={() => onGoToUnit(unit.unitId)} type="button">
              {label}
            </button>
          )}
          units={orderedUnits(content)}
        />
      </div>
      {decisions.length > 0 ? (
        <div className="rv-guide-row">
          <span className="rv-guide-label">需要你决定</span>
          <ul className="rv-guide-decisions">
            {decisions.map(({ unit, item }) => (
              <li key={unit.unitId}>
                <button className="rv-text-button" onClick={() => onGoToUnit(unit.unitId)} type="button">
                  <Icon name="diamond" />
                  <strong>{unit.title}</strong>
                </button>
                {item ? <p className="rv-small rv-muted">{item}</p> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {previous}
      {content.splitRationale ? (
        <details className="rv-guide-more">
          <summary className="rv-expand-title">
            <Icon className="rv-chevron" name="chevron" />
            为什么这样拆
          </summary>
          <p>{content.splitRationale}</p>
        </details>
      ) : null}
      {unassigned > 0 ? (
        <details className="rv-guide-more">
          <summary className="rv-expand-title">
            <Icon className="rv-chevron" name="chevron" />
            未纳入单元的修改 {unassigned}
          </summary>
          <CoverageList content={content} mergeRequestWebUrl={mergeRequestWebUrl} />
        </details>
      ) : null}
      {footer}
    </section>
  );
}

/** A unit's note beside its first hunk on the diff-first page: one line closed, its prose and items open. */
export function SideNote({
  unit,
  number,
  depth,
  richText,
}: {
  unit: NormalizedUnit;
  number: number;
  depth: Depth;
  richText: (parts: NormalizedUnit["narrative"]["briefed"]) => ReactNode;
}) {
  // §18.12.5: open where the agent is unsure or sure of a problem; a clean note stays one line, its tag still visible.
  const [open, setOpen] = useState(needsAttention(unit));
  return (
    <aside aria-label={`单元 ${number} 侧注`} className={open ? "rv-side-note rv-open" : "rv-side-note"}>
      <button aria-expanded={open} className="rv-side-note-head" onClick={() => setOpen(!open)} type="button">
        <span className="rv-order-number">{circledNumber(number)}</span>
        <span className="rv-side-note-title">{unit.title}</span>
        <AssessmentTag short unit={unit} />
        <Icon className="rv-chevron" name={open ? "down" : "chevron"} />
      </button>
      {open ? (
        <div className="rv-side-note-body">
          <div className="rv-side-note-tags">
            <AssessmentTag unit={unit} />
            <RoleTag role={roleOf(unit)} />
          </div>
          {unit.narrative.briefed.length ? <p>{richText(unit.narrative.briefed)}</p> : null}
          {unit.narrative.explained.length ? <p>{richText(unit.narrative.explained)}</p> : null}
          {unit.keyLines.length ? (
            <div className="rv-side-note-section">
              <strong>本单元要看的行</strong>
              {unit.keyLines.map((keyLine) => (
                <p key={`${keyLine.path}:${keyLine.line}`}>
                  <code>
                    {keyLine.path.split("/").pop()}:{keyLine.line}
                  </code>{" "}
                  {keyLine.note}
                </p>
              ))}
            </div>
          ) : null}
          {unit.suggestion.items.length ? (
            <div className="rv-side-note-section">
              <strong>建议 · {VERDICT_LABELS[unit.suggestion.verdict]}</strong>
              <ol>
                {unit.suggestion.items.map((item) => (
                  <li key={item.itemId}>{item.text}</li>
                ))}
              </ol>
            </div>
          ) : null}
          <Link className="rv-side-note-open" to={unitSearch(unit.unitId, depth)}>
            以单元打开 <Icon name="arrow" />
          </Link>
        </div>
      ) : null}
    </aside>
  );
}

// ---------------------------------------------------------------------------
// Binary images (§15.1.4)
// ---------------------------------------------------------------------------

function PreviewImage({ src, alt, onFail }: { src: string; alt: string; onFail: () => void }) {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  return (
    <figure className="rv-image-preview">
      <a href={src} rel="noopener noreferrer" target="_blank" title="在新标签页打开原图">
        <img
          alt={alt}
          onError={onFail}
          onLoad={(event) => setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
          src={src}
        />
      </a>
      {size ? (
        <figcaption>
          {size.width} × {size.height}
        </figcaption>
      ) : null}
    </figure>
  );
}

export function BinaryPreview({ file, imageUrl, mergeRequestWebUrl }: { file: DiffFile; imageUrl: (side: "old" | "new") => string; mergeRequestWebUrl: string }) {
  const [failed, setFailed] = useState(false);
  const diffUrl = `${mergeRequestWebUrl.replace(/\/$/, "")}/diffs`;
  if (failed) {
    return (
      <p className="rv-binary-fallback">
        <Icon name="file" />
        二进制文件（图片），
        <a href={diffUrl} rel="noopener noreferrer" target="_blank">
          在 GitLab 查看 →
        </a>
      </p>
    );
  }
  const sides = previewSides(file);
  return (
    <div className="rv-binary-preview">
      <div className={sides.length > 1 ? "rv-image-pair" : undefined}>
        {sides.map((side) => (
          <div key={side}>
            {sides.length > 1 ? <span className="rv-small rv-faint">{side === "old" ? "改动前" : "改动后"}</span> : null}
            <PreviewImage alt={`${filePath(file)}（${side === "old" ? "改动前" : "改动后"}）`} onFail={() => setFailed(true)} src={imageUrl(side)} />
          </div>
        ))}
      </div>
      <p className="rv-small rv-muted">
        {imageFormat(file)} ·{" "}
        <a href={diffUrl} rel="noopener noreferrer" target="_blank">
          在 GitLab 查看 →
        </a>
      </p>
    </div>
  );
}
