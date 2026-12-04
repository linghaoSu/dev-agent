import { Fragment, useState, type ReactNode } from "react";
import { fetchUpstreamImpact, type UpstreamImpactDetail } from "../../api.ts";
import { Link } from "react-router-dom";
import type { AbsorbedUnit, NormalizedReviewView, NormalizedUnit, RichText as RichTextData, VerifiedEvidence } from "@ci-agent/shared";
import { SELF_ASSESSMENT_LABELS } from "@ci-agent/shared";

import { EvidenceChip } from "./Dialogs.tsx";
import { Icon } from "./icons.tsx";
import { tip } from "./Tooltip.tsx";
import { DEPTHS, REVIEW_VIEW_ACTIONS_UI, shortId, taskUrl, unitEyebrow, type ControlState, type Depth } from "./model.ts";
import { AssessmentTag, ChainBar, IslandsNotice, PseudocodeCard, RiskTags, RoleTag, TraceCard } from "./ReadabilityViews.tsx";
import { circledNumber, roleOf } from "./readability.ts";

export function RichText({
  parts,
  evidenceById,
  onOpenEvidence,
}: {
  parts: RichTextData;
  evidenceById: Map<string, VerifiedEvidence>;
  onOpenEvidence: (id: string) => void;
}) {
  return (
    <>
      {parts.map((part, index) => {
        const evidence = part.evidenceId ? evidenceById.get(part.evidenceId) : undefined;
        if (!evidence) {
          return <span key={index}>{part.text}</span>;
        }
        const unverified = evidence.verification === "unverified";
        const cites = (part.cites ?? []).map((id) => evidenceById.get(id)).filter((item): item is VerifiedEvidence => item !== undefined);
        return (
          <Fragment key={index}>
            {/* A span, not a <button>: a button is laid out inline-block and cannot wrap mid-claim in a narrow column. */}
            <span
              aria-label={`${part.text}；查看证据 ${evidence.label}`}
              className={unverified ? "rv-claim rv-unverified" : evidence.kind === "gap" ? "rv-claim rv-gap-claim" : "rv-claim"}
              data-evidence-id={evidence.id}
              onClick={() => onOpenEvidence(evidence.id)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onOpenEvidence(evidence.id);
                }
              }}
              role="button"
              tabIndex={0}
            >
              {part.text}
              <Icon name={evidence.kind} />
              {unverified ? <span className="rv-unverified-tag">未核实</span> : evidence.kind === "gap" ? <span className="rv-gap-tag">缺证据</span> : null}
            </span>
            {/* §15.1.4: further evidence for the same claim, as small numbered markers. */}
            {cites.map((cite, position) => (
              <button
                aria-label={`另一条证据：${cite.label}`}
                className={cite.verification === "unverified" ? "rv-cite rv-unverified" : "rv-cite"}
                data-evidence-id={cite.id}
                key={cite.id}
                onClick={() => onOpenEvidence(cite.id)}
                {...tip(cite.label)}
                type="button"
              >
                {position + 1}
              </button>
            ))}
          </Fragment>
        );
      })}
    </>
  );
}

const STATUS_NAMES = { done: "已完成", not_done: "未完成", no_evidence: "无证据" } as const;
const STATUS_ICONS = { done: "check", not_done: "close", no_evidence: "gap" } as const;
const BLAST_NAMES = { info: "信息", warn: "注意", risk: "风险" } as const;
const BLAST_TONES = { info: "rv-muted", warn: "rv-warn", risk: "rv-danger" } as const;

export function unitSearch(unitId: string, depth: Depth): string {
  return `?unit=${encodeURIComponent(unitId)}&depth=${depth}`;
}

export function UnitPanel({
  unit,
  units,
  content,
  numbers,
  depth,
  agent,
  viewTaskId,
  notResumedReason,
  evidenceById,
  regenerate,
  openAdopt,
  onRegenerate,
  onOpenEvidence,
  onOpenAdopt,
  onJump,
  onOpenFile,
  projectUrl,
  mergeRequest,
  breadcrumb = null,
}: {
  /** project-profile §2.5.6: where a risk entry's downstream detail is read from. */
  mergeRequest?: { projectId: number; iid: number };
  /** §18.13.5「总览 › 组标题」before the eyebrow, in a view with groups. */
  breadcrumb?: ReactNode;
  unit: NormalizedUnit;
  units: NormalizedUnit[];
  content: NormalizedReviewView;
  /** Reading-order positions (§15.1.3). */
  numbers: Map<string, number>;
  depth: Depth;
  agent: string;
  viewTaskId: string | null;
  /** Phase 2 2.3-7: on AX, why this view did not resume its review's session (generationInfo.notResumed). */
  notResumedReason?: string;
  evidenceById: Map<string, VerifiedEvidence>;
  regenerate: ControlState;
  openAdopt: ControlState;
  onRegenerate: () => void;
  onOpenEvidence: (id: string) => void;
  onOpenAdopt: (unitId: string) => void;
  onJump: (path: string, line: number) => void;
  /** §18.15: scrolls the unit's diff to its first change in a file (the islands notice). */
  onOpenFile: (path: string) => void;
  projectUrl: string;
}) {
  const showInsights = unit.tier !== "static" && (unit.flow || unit.keyLines.length > 0);
  // §18.12.5: no tier wording and no tick in the eyebrow — the unit's place, then its self-assessment tag.
  const eyebrowIcon = unit.tier === "static" ? "lock" : "layers";
  return (
    <>
      <section>
        <div className="rv-eyebrow">
          <Icon name={eyebrowIcon} />
          {breadcrumb ? (
            <>
              {breadcrumb}
              <span aria-hidden="true">·</span>
            </>
          ) : null}
          {unitEyebrow(unit, units)}
          <span className="rv-faint">
            · 单元 {numbers.get(unit.unitId)} / {units.length}
          </span>
          <AssessmentTag unit={unit} />
          {unit.synthetic ? <span className="rv-mini-badge">合成单元</span> : null}
        </div>
        <div className="rv-unit-title-row">
          <h1>{unit.title}</h1>
          <span className="rv-unit-tags">
            <RoleTag role={roleOf(unit)} />
            <RiskTags evidenceById={evidenceById} onOpenEvidence={onOpenEvidence} risks={unit.risks} />
          </span>
          <button
            aria-label="重新生成审查视图"
            className="rv-icon-btn"
            disabled={!regenerate.enabled}
            onClick={onRegenerate}
            title={regenerate.enabled ? "重新生成 · 冷启动，不续接会话" : regenerate.reason}
            type="button"
          >
            <Icon name="refresh" />
          </button>
        </div>
        <ChainBar content={content} depth={depth} numbers={numbers} unit={unit} />
        {unit.islands?.length ? <IslandsNotice islands={unit.islands} key={unit.unitId} onOpenFile={onOpenFile} /> : null}
        {/* §18.12.4: only the server's own units still explain themselves here; an old view's tier prose (「无需人工审阅」) is not shown. */}
        {unit.synthetic && unit.tier !== "static" ? <p className="rv-tier-reason">{unit.tierReason}</p> : null}
        {unit.tier === "static" ? null : <SelfAssessmentCard evidenceById={evidenceById} onOpenEvidence={onOpenEvidence} unit={unit} />}
        {unit.absorbed?.length ? <AbsorbedUnits absorbed={unit.absorbed} /> : null}
        <div className="rv-unit-subrow">
          <nav aria-label="叙述详略" className="rv-segmented rv-depth-switch">
            {DEPTHS.map((entry) => (
              <Link aria-current={entry.id === depth ? "page" : undefined} key={entry.id} replace to={unitSearch(unit.unitId, entry.id)}>
                <Icon name="bars" />
                {entry.label}
              </Link>
            ))}
          </nav>
          <div className="rv-unit-source">
            <Icon name="agent" />
            <span>{agent}</span>
            {viewTaskId ? (
              <>
                <span className="rv-sep" />
                <span>视图任务</span>
                <a href={taskUrl(viewTaskId)} rel="noopener noreferrer" target="_blank">
                  {shortId(viewTaskId)}
                  <Icon name="external" />
                </a>
              </>
            ) : null}
            {notResumedReason ? (
              <>
                <span className="rv-sep" />
                <span data-testid="review-view-not-resumed">本次没有续接评审会话：{notResumedReason}</span>
              </>
            ) : null}
          </div>
        </div>
        <p className="rv-narrative">
          <RichText evidenceById={evidenceById} onOpenEvidence={onOpenEvidence} parts={unit.narrative[depth]} />
        </p>
      </section>

      {unit.tier === "static" ? (
        <section className="rv-static-notice">
          <Icon name="lock" />
          <div>
            <strong>由服务端规则归类</strong>
            <p>生成文件可展开检查，不计入人工已看进度。{unit.tierReason}</p>
          </div>
        </section>
      ) : null}

      {showInsights ? (
        <div className="rv-insights">
          {unit.flow ? <FlowCard flow={unit.flow} onJump={onJump} /> : null}
          {unit.keyLines.length > 0 ? (
            <section className="rv-card rv-keylines-card">
              <div className="rv-card-heading">
                <h2>本单元要看的行</h2>
                <span className="rv-small rv-faint">{unit.keyLines.length} 处</span>
              </div>
              {unit.keyLines.map((keyLine, position) => (
                <div className="rv-key-line" key={`${position}:${keyLine.path}:${keyLine.line}`}>
                  <div className="rv-key-code-row">
                    {/* §18.11: the same number as the pill on this line in the diff below. */}
                    <span aria-hidden="true" className="rv-keyline-number">
                      {circledNumber(position + 1)}
                    </span>
                    <code>{keyLine.code.trim()}</code>
                    <a
                      aria-label={`定位 ${keyLine.path} 第 ${keyLine.line} 行`}
                      href={`#L${keyLine.line}`}
                      onClick={(event) => {
                        event.preventDefault();
                        onJump(keyLine.path, keyLine.line);
                      }}
                    >
                      {keyLine.line} ↓
                    </a>
                  </div>
                  <p>{keyLine.note}</p>
                </div>
              ))}
            </section>
          ) : null}
        </div>
      ) : null}

      {unit.trace || unit.pseudocode ? (
        <div className="rv-insights rv-insights-stacked">
          {unit.trace ? <TraceCard evidenceById={evidenceById} onJump={onJump} trace={unit.trace} /> : null}
          {unit.pseudocode ? <PseudocodeCard text={unit.pseudocode} /> : null}
        </div>
      ) : null}

      {depth === "guided" ? (
        <GuidedCard
          evidenceById={evidenceById}
          onOpenAdopt={onOpenAdopt}
          onOpenEvidence={onOpenEvidence}
          openAdopt={openAdopt}
          projectUrl={projectUrl}
          unit={unit}
          {...(mergeRequest ? { mergeRequest } : {})}
        />
      ) : null}
    </>
  );
}

function FlowCard({ flow, onJump }: { flow: NonNullable<NormalizedUnit["flow"]>; onJump: (path: string, line: number) => void }) {
  const steps = (items: typeof flow.before) =>
    items.map((step, index) => (
      <Fragment key={index}>
        <span className={`rv-flow-node rv-${step.tone}`}>{step.label}</span>
        {step.repeat ? (
          <span className="rv-repeat">
            <Icon name="refresh" /> ×{step.repeat}
          </span>
        ) : null}
        {index < items.length - 1 ? (
          <span className="rv-flow-edge">
            {step.edge ? <code>{step.edge}</code> : null}
            <Icon name="arrow" />
          </span>
        ) : null}
      </Fragment>
    ));
  return (
    <section className="rv-card rv-flow-card">
      <div className="rv-card-heading">
        <h2>
          <span className="rv-mono">{flow.subject}</span> 如何变化
        </h2>
        {flow.anchor ? (
          <button
            aria-label={`定位 ${flow.anchor.path} 第 ${flow.anchor.startLine} 至 ${flow.anchor.endLine} 行`}
            className="rv-anchor-link"
            onClick={() => flow.anchor && onJump(flow.anchor.path, flow.anchor.startLine)}
            type="button"
          >
            {flow.anchor.startLine}–{flow.anchor.endLine}
            <Icon name="down" />
          </button>
        ) : null}
      </div>
      <div className="rv-flow-row">
        <span className="rv-flow-label">BEFORE</span>
        <div className="rv-flow-steps">{steps(flow.before)}</div>
      </div>
      <div className="rv-flow-row">
        <span className="rv-flow-label">AFTER</span>
        <div className="rv-flow-steps">{steps(flow.after)}</div>
      </div>
    </section>
  );
}

export type EvidenceProps = { evidenceById: Map<string, VerifiedEvidence>; onOpenEvidence: (id: string) => void };

export function EvidenceChips({ ids, evidenceById, onOpenEvidence }: { ids: string[] } & EvidenceProps) {
  return (
    <div className="rv-evidence-chips" data-evidence-group="">
      {ids.map((id) => (
        <EvidenceChip evidence={evidenceById.get(id)} key={id} onOpen={onOpenEvidence} />
      ))}
    </div>
  );
}

function CriteriaList({ criteria, projectUrl, ...evidence }: { criteria: NonNullable<NormalizedUnit["criteria"]>; projectUrl: string } & EvidenceProps) {
  return (
    <>
      <div className="rv-card-heading">
        <h2>完成条件</h2>
        <span className="rv-small rv-faint">来自关联工单</span>
      </div>
      <div className="rv-criteria-source">
        {criteria.source.title}
        <a href={`${projectUrl}/-/issues/${criteria.source.iid}`} rel="noopener noreferrer" target="_blank">
          #{criteria.source.iid} <Icon name="external" />
        </a>
      </div>
      {criteria.items.map((item) => (
        <div className="rv-criterion" key={item.text}>
          <span className={`rv-status-symbol rv-${item.status}`}>
            <Icon name={STATUS_ICONS[item.status]} />
          </span>
          <div>
            <div className="rv-criterion-title">
              {item.text}
              <span className={`rv-status-word rv-${item.status}`}>{STATUS_NAMES[item.status]}</span>
            </div>
            <p className="rv-detail-text">{item.detail}</p>
            <EvidenceChips ids={item.evidenceIds} {...evidence} />
          </div>
        </div>
      ))}
    </>
  );
}

function BlastList({
  items,
  asSection,
  mergeRequest,
  ...evidence
}: { items: NormalizedUnit["blastRadius"]; asSection: boolean; mergeRequest?: { projectId: number; iid: number } } & EvidenceProps) {
  return (
    <section className={asSection ? "rv-blast-section" : undefined}>
      <h2 className={asSection ? undefined : "rv-card-heading"}>影响范围</h2>
      {items.map((item) => (
        <div className="rv-criterion" key={item.title}>
          <span className={BLAST_TONES[item.level]}>
            <Icon name={item.level === "info" ? "info" : "warning"} />
          </span>
          <div>
            <div className="rv-criterion-title">
              <span className={`rv-blast-level ${BLAST_TONES[item.level]}`}>{BLAST_NAMES[item.level]}</span>
              {item.title}
            </div>
            <p className="rv-detail-text">{item.detail}</p>
            {item.upstreamImpact && mergeRequest ? <UpstreamImpactToggle
                // Keyed by what it shows: another unit's entry starts closed and reads its own detail.
                impact={item.upstreamImpact}
                key={`${item.upstreamImpact.changeSetId}:${item.upstreamImpact.changeIds.join(",")}`}
                mergeRequest={mergeRequest}
              /> : null}
            <EvidenceChips ids={item.evidenceIds} {...evidence} />
          </div>
        </div>
      ))}
    </section>
  );
}

/**
 * project-profile §2.5.6: a server-made risk entry opens in place into the
 * downstream projects the viewer can read, with sample call sites; the rest
 * as a count. Fetched on first open.
 */
function UpstreamImpactToggle({ impact, mergeRequest }: { impact: { changeSetId: string; changeIds: string[] }; mergeRequest: { projectId: number; iid: number } }) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<UpstreamImpactDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !detail) {
      setError(null);
      fetchUpstreamImpact(mergeRequest.projectId, mergeRequest.iid, impact.changeSetId, impact.changeIds)
        .then(setDetail, (caught: unknown) => setError(caught instanceof Error ? caught.message : "无法读取下游明细"));
    }
  };
  return (
    <div className="rv-upstream">
      <button aria-expanded={open} className="rv-upstream-toggle" onClick={toggle} type="button">
        <Icon name="chevron" />{open ? "收起下游明细" : "展开下游明细"}
      </button>
      {open ? (
        <div className="rv-upstream-list">
          {error ? <p className="rv-small rv-danger">{error}</p> : null}
          {!detail && !error ? <p className="rv-small rv-muted">读取中…</p> : null}
          {detail?.projects.map((project) => (
            <div className="rv-upstream-row" key={project.projectId}>
              <div>
                <div className="rv-upstream-project">
                  <span className={`rv-upstream-lang ${project.language}`}>{project.language === "go" ? "Go" : "TS"}</span>
                  <code>{project.path}</code>
                  <span className="rv-muted rv-small">{project.visibility}</span>
                </div>
                <div className="rv-upstream-samples">
                  {project.samples.map((sample) => (
                    <code key={`${sample.path}:${sample.line}:${sample.exportName}`}>{sample.exportName} · {sample.path}:{sample.line}</code>
                  ))}
                </div>
              </div>
              <span className="rv-upstream-count">{project.references} 处</span>
            </div>
          ))}
          {detail && detail.hidden.projects > 0 ? (
            <div className="rv-upstream-row rv-muted">
              <span>另有 {detail.hidden.projects} 个你无权查看的项目</span>
              <span className="rv-upstream-count">{detail.hidden.references} 处</span>
            </div>
          ) : null}
          {detail && detail.projects.length === 0 && detail.hidden.projects === 0 ? <p className="rv-small rv-muted">下游引用已变化，当前没有记录。</p> : null}
          <p className="rv-small rv-muted">引用数来自各下游项目默认分支的代码索引；前端锁定旧版本客户端时，线上协议变化在后端部署后同样生效。</p>
        </div>
      ) : null}
    </div>
  );
}

function SuggestionCard({ unit, openAdopt, onOpenAdopt }: { unit: NormalizedUnit; openAdopt: ControlState; onOpenAdopt: (unitId: string) => void }) {
  const { criteria, suggestion } = unit;
  const incomplete = criteria?.items.filter((item) => item.status !== "done").length ?? 0;
  return (
    <section className="rv-suggestion-card">
      <div className="rv-suggestion-head">
        <div className="rv-suggestion-title">
          <strong>建议 · {suggestion.verdict === "request_changes" ? "要求修改" : "需要决定"}</strong>
          {criteria ? (
            <span>
              {criteria.items.length} 条中 {incomplete} 条未完成
            </span>
          ) : null}
        </div>
        {REVIEW_VIEW_ACTIONS_UI ? (
          <button className="rv-btn" disabled={!openAdopt.enabled} onClick={() => onOpenAdopt(unit.unitId)} title={openAdopt.reason} type="button">
            采纳 <Icon name="arrow" />
          </button>
        ) : null}
      </div>
      <ol>
        {suggestion.items.map((item) => (
          <li key={item.itemId}>{item.text}</li>
        ))}
      </ol>
    </section>
  );
}

/**
 * §18.12.5: the agent's self-assessment of this unit — level, its reason and
 * evidence, what the server changed — or why there is none. A clean one ends
 * with a reminder that the diff still needs reading.
 */
export function SelfAssessmentCard({ unit, ...evidence }: { unit: NormalizedUnit } & EvidenceProps) {
  const assessment = unit.selfAssessment;
  return (
    <section aria-label="agent 自评" className={`rv-assess-card rv-assess-card-${assessment?.level ?? "unassessed"}`}>
      <div className="rv-assess-card-head">
        <strong>agent 自评</strong>
        <AssessmentTag unit={unit} />
      </div>
      <SelfAssessmentBody unit={unit} {...evidence} />
    </section>
  );
}

/** The self-assessment's reason, evidence and adjustment — shared by the card and the §18.14 sidebar. */
export function SelfAssessmentBody({ unit, ...evidence }: { unit: NormalizedUnit } & EvidenceProps) {
  const assessment = unit.selfAssessment;
  if (!assessment) {
    return <p className="rv-faint">{unit.synthetic ? "这个单元由服务端生成，agent 没有审阅它，请直接看 diff。" : "生成这个视图时还没有 agent 自评，请结合 diff 审阅。"}</p>;
  }
  return (
    <>
      <p>{assessment.reason}</p>
      {assessment.evidenceIds.length ? <EvidenceChips ids={assessment.evidenceIds} {...evidence} /> : null}
      {assessment.adjusted ? (
        <p className="rv-assess-adjusted">
          服务端调整：
          {assessment.adjusted.from ? `agent 原自评『${SELF_ASSESSMENT_LABELS[assessment.adjusted.from]}』` : "agent 没有给出自评"}
          {assessment.adjusted.reasons.length ? ` —— ${assessment.adjusted.reasons.join("；")}` : null}
        </p>
      ) : null}
      {assessment.level === "clean" ? <p className="rv-small rv-faint">这是 agent 对自己结论的判断，仍需你看过 diff。</p> : null}
    </>
  );
}

function emptyGuidedNote(unit: NormalizedUnit): string {
  if (unit.tier === "static") return "服务端规则已处理此单元。";
  return unit.suggestion.verdict === "approve" ? "agent 建议批准，此单元没有需要采纳的建议。" : "此单元没有需要采纳的建议。";
}

/** Guided depth: acceptance criteria, blast radius and the unit's suggestion (§3.2). */
function GuidedCard({
  unit,
  openAdopt,
  onOpenAdopt,
  projectUrl,
  mergeRequest,
  ...evidence
}: {
  unit: NormalizedUnit;
  openAdopt: ControlState;
  onOpenAdopt: (unitId: string) => void;
  projectUrl: string;
  mergeRequest?: { projectId: number; iid: number };
} & EvidenceProps) {
  const { criteria, blastRadius, suggestion } = unit;
  const showSuggestion = suggestion.verdict !== "approve" && suggestion.items.length > 0;
  const empty = !criteria && blastRadius.length === 0 && !showSuggestion;
  return (
    <section className="rv-card rv-guided-card">
      {criteria ? <CriteriaList criteria={criteria} projectUrl={projectUrl} {...evidence} /> : null}
      {blastRadius.length > 0 ? <BlastList asSection={Boolean(criteria)} items={blastRadius} {...(mergeRequest ? { mergeRequest } : {})} {...evidence} /> : null}
      {showSuggestion ? <SuggestionCard onOpenAdopt={onOpenAdopt} openAdopt={openAdopt} unit={unit} /> : null}
      {empty ? <p className="rv-small rv-muted">{emptyGuidedNote(unit)}</p> : null}
    </section>
  );
}

/**
 * §18.13.9: the units the server merged into this one (V21), one collapsed
 * line by default. Their hunks are in this unit's diff; tests under「测试」.
 */
export function AbsorbedUnits({ absorbed }: { absorbed: AbsorbedUnit[] }) {
  return (
    <details className="rv-absorbed">
      <summary className="rv-expand-title">
        <Icon className="rv-chevron" name="chevron" />
        并入了 {absorbed.length} 个原单元
      </summary>
      <ul>
        {absorbed.map((item) => (
          <li key={item.unitId}>
            <span className="rv-mini-badge">{item.kind === "test" ? "测试" : "接线"}</span> 原单元『{item.title}』
            <span className="rv-faint">（{item.hunkIds.length} 个 hunk）</span>
            {item.summary ? `：${item.summary}` : null}
          </li>
        ))}
      </ul>
      <p className="rv-small rv-faint">这些原单元没有需要单独判断的地方：测试是这个单元结论的证据，接线和机械改动服务于它。它们的改动在下面的 diff 里。</p>
    </details>
  );
}
