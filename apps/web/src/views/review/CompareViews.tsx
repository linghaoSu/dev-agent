import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import type {
  ReviewViewComparisonMeta,
  ReviewViewCompareResponse,
  ReviewViewPreviousComparison,
  ReviewViewRangeDiffFile,
  ReviewViewRangeDiffLine,
  ReviewViewResponse,
  ReviewViewStats,
  ReviewViewUnitDiff,
  ReviewViewUnitRef,
  ReviewViewVersion,
  VerifiedEvidence,
} from "@ci-agent/shared";

import type { ReviewViewBackend } from "./backend.ts";
import {
  FIELD_LABELS,
  fieldValueText,
  MATCH_SOURCE_TEXT,
  PREVIOUS_STATUS_LABELS,
  PREVIOUS_STATUS_ORDER,
  approxTokens,
  EXPIRED_HINT,
  compareHref,
  compareNeedsPolling,
  compareTitle,
  crossGenerationNotice,
  estimateText,
  exactTokens,
  expiredMeta,
  fromOptionGroups,
  generationSegments,
  explainControl,
  isDowngraded,
  mergeSourcesOf,
  previousItemsByUnit,
  previousStateText,
  previousVersionOf,
  rangeDiffHeadline,
  rangeStatusText,
  similarityText,
  spansGenerations,
  structuralSections,
  toOptions,
  triggeredByText,
  unitHref,
  versionLabel,
  versionMeta,
  versionName,
} from "./compare.ts";
import { ApiError } from "../../api.ts";
import { EvidenceChip, useModalDialog } from "./Dialogs.tsx";
import { Icon } from "./icons.tsx";
import { formatTime, shortSha } from "./model.ts";

/**
 * C2 (docs/design/review-view-design.md §15.3): the version picker, the
 * 「上一版建议」card for the overview and the guide, the token line under the
 * overview's intent, and the comparison page with its「生成说明」dialog.
 */

const POLL_MS = 5_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Versions (§15.3.3)
// ---------------------------------------------------------------------------

/**
 * The versions of every generation of the MR (§18.3.2), expired ones included;
 * null while loading or when the list could not be read.
 */
export function useVersions(backend: ReviewViewBackend | null, projectId: number, mergeRequestIid: number, viewId: string): ReviewViewVersion[] | null {
  const [versions, setVersions] = useState<ReviewViewVersion[] | null>(null);
  useEffect(() => {
    if (!backend) return;
    let cancelled = false;
    backend
      .versions(projectId, mergeRequestIid)
      .then((list) => {
        if (!cancelled) setVersions(list);
      })
      // The picker is an aid: without the list the page simply shows no picker.
      .catch(() => {
        if (!cancelled) setVersions(null);
      });
    return () => {
      cancelled = true;
    };
  }, [backend, projectId, mergeRequestIid, viewId]);
  return versions;
}

function VersionItem({ version, versions, viewId, onPick }: { version: ReviewViewVersion; versions: ReviewViewVersion[]; viewId: string; onPick: () => void }) {
  if (version.expired) {
    // §18.3.3: listed, but neither openable nor a baseline.
    return (
      <li>
        <span aria-disabled="true" className="rv-version-expired" title={EXPIRED_HINT}>
          <strong>
            {versionLabel(version, versions)} <span className="rv-version-expired-tag">已过期</span>
          </strong>
          <span className="rv-faint">{expiredMeta(version)}</span>
        </span>
      </li>
    );
  }
  return (
    <li>
      <Link aria-current={version.id === viewId ? "page" : undefined} onClick={onPick} to={`/reviews/${encodeURIComponent(version.id)}`}>
        <strong>{versionLabel(version, versions)}</strong>
        <span className="rv-faint">
          {versionMeta(version)}
          {version.units === null ? "" : ` · ${version.units} 个单元`}
        </span>
      </Link>
    </li>
  );
}

/**
 * 「版本 2（当前）· 16a8857 · 11-06 16:20 · READY」beside the page title; the
 * list opens every version, the last entry the comparison page. Once the MR
 * was reopened the list is cut into generations,「第 2 轮 · 进行中」on top (§18.3.3).
 */
export function VersionPicker({ versions, viewId }: { versions: ReviewViewVersion[]; viewId: string }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const current = versions.find((version) => version.id === viewId);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  if (!current) return null;
  const previous = previousVersionOf(versions, viewId);
  const segmented = spansGenerations(versions);
  const close = () => setOpen(false);
  return (
    <div className="rv-version-picker" ref={rootRef}>
      <button aria-expanded={open} aria-haspopup="true" className="rv-version-button" onClick={() => setOpen((value) => !value)} type="button">
        <span>{versionLabel(current, versions)}</span>
        <span className="rv-faint">{versionMeta(current)}</span>
        <Icon className="rv-version-chevron" name="down" />
      </button>
      {open ? (
        <div className="rv-version-menu">
          {segmented ? (
            <div className="rv-version-segments">
            {generationSegments(versions).map((segment) => (
              <section aria-label={segment.heading} className="rv-version-segment" key={segment.generation}>
                <h3 className="rv-version-segment-title">{segment.heading}</h3>
                <ul>
                  {segment.versions.map((version) => (
                    <VersionItem key={version.id} onPick={close} version={version} versions={versions} viewId={viewId} />
                  ))}
                </ul>
              </section>
            ))}
            </div>
          ) : (
            <ul aria-label="同一轮 MR 生命周期内的版本">
              {[...versions].reverse().map((version) => (
                <VersionItem key={version.id} onPick={close} version={version} versions={versions} viewId={viewId} />
              ))}
            </ul>
          )}
          {previous ? (
            <Link className="rv-version-compare" onClick={close} to={compareHref(viewId, previous.id)}>
              对比两个版本… <Icon name="arrow" />
            </Link>
          ) : (
            <span className="rv-version-compare rv-faint">没有可对比的更早版本</span>
          )}
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tokens and「上一版建议」(§15.3.2, §15.4)
// ---------------------------------------------------------------------------

/** Shows token usage for view generation and automatic comparison. */
export function ViewTokens({ stats }: { stats: ReviewViewStats | null }) {
  if (stats?.tokens === undefined) return null;
  return (
    <p className="rv-view-tokens">
      <span>视图生成 {exactTokens(stats.tokens)}</span>
      {stats.compareTokens === undefined ? null : <span>自动对比 {exactTokens(stats.compareTokens)}</span>}
    </p>
  );
}

function PreviousCounts({ comparison }: { comparison: ReviewViewPreviousComparison }) {
  return (
    <span className="rv-previous-counts">
      {PREVIOUS_STATUS_ORDER.map((status) => (
        <span className={`rv-previous-count rv-previous-${status}`} key={status}>
          {PREVIOUS_STATUS_LABELS[status]} <strong>{comparison.counts[status]}</strong>
        </span>
      ))}
    </span>
  );
}

/**
 * §15.3.2: how the baseline view's suggestion items fared. Counts on one line,
 * the items by baseline unit when opened. `compact` is the guide card's row.
 */
export function PreviousSuggestions({
  comparison,
  versions,
  evidenceById,
  onOpenEvidence,
  compact = false,
}: {
  comparison: ReviewViewPreviousComparison;
  versions: ReviewViewVersion[] | null;
  evidenceById: (id: string) => VerifiedEvidence | undefined;
  onOpenEvidence: (id: string) => void;
  compact?: boolean;
}) {
  const baseline = versions?.find((version) => version.id === comparison.fromViewId);
  const source = `${baseline && versions ? `${versionName(baseline, versions)} · ` : ""}${shortSha(comparison.fromHeadSha)}`;
  const tokens = comparison.tokens === null ? null : `自动对比 · ${approxTokens(comparison.tokens)}`;
  const state = previousStateText(comparison);
  const body = state ? (
    <p className={comparison.status === "FAILED" ? "rv-previous-state rv-warn" : "rv-previous-state rv-muted"}>
      {state}
      {comparison.status === "FAILED" && comparison.statusReason ? `：${comparison.statusReason}` : ""}
    </p>
  ) : (
    <details className="rv-previous-details">
      <summary className="rv-expand-title">
        <PreviousCounts comparison={comparison} />
        <Icon className="rv-chevron" name="chevron" />
      </summary>
      <div className="rv-previous-units">
        {previousItemsByUnit(comparison).map(({ unitId, items }) => (
          <section className="rv-previous-unit" key={unitId}>
            <a className="rv-previous-unit-id" href={`/reviews/${encodeURIComponent(comparison.fromViewId)}?unit=${encodeURIComponent(unitId)}`}>
              <code>{unitId}</code> 上一版单元
            </a>
            {items.map((item) => (
              <div className="rv-previous-item" key={item.itemId}>
                <span className={`rv-previous-tag rv-previous-${item.status}`}>{PREVIOUS_STATUS_LABELS[item.status]}</span>
                <div>
                  <p className="rv-previous-text">{item.text}</p>
                  {item.note ? <p className={isDowngraded(item) ? "rv-small rv-warn" : "rv-small rv-muted"}>{item.note}</p> : null}
                  {item.evidenceIds.length > 0 ? (
                    <div className="rv-previous-evidence">
                      {item.evidenceIds.map((id) => (
                        <EvidenceChip evidence={evidenceById(id)} key={id} onOpen={onOpenEvidence} />
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            ))}
          </section>
        ))}
      </div>
    </details>
  );
  if (compact) {
    return (
      <div className="rv-guide-row">
        <span className="rv-guide-label">上一版建议</span>
        <div className="rv-previous-compact">
          <span className="rv-small rv-faint">
            {source}
            {tokens ? ` · ${tokens}` : ""}
          </span>
          {body}
        </div>
      </div>
    );
  }
  return (
    <section aria-label="上一版建议" className="rv-card rv-previous-card">
      <div className="rv-card-heading">
        <h2>
          上一版建议 <span className="rv-faint">· {source}</span>
        </h2>
        {tokens ? <span className="rv-small rv-faint">{tokens}</span> : null}
      </div>
      {body}
    </section>
  );
}

// ---------------------------------------------------------------------------
// The comparison page (§15.3.4)
// ---------------------------------------------------------------------------

type CompareLoad =
  | { kind: "loading" }
  | { kind: "ready"; data: ReviewViewCompareResponse }
  | { kind: "error"; message: string; status?: number };

export function ComparePage({
  data,
  backend,
  fromId,
  devSample,
  setToast,
}: {
  data: ReviewViewResponse;
  backend: ReviewViewBackend;
  fromId: string | null;
  devSample: boolean;
  setToast: (message: string) => void;
}) {
  const { view } = data;
  const navigate = useNavigate();
  const versions = useVersions(backend, view.projectId, view.mergeRequestIid, view.id);
  // Without `?from=` the page starts from the newest comparable older version.
  const defaultFrom = versions ? previousVersionOf(versions, view.id)?.id : undefined;
  const from = fromId ?? defaultFrom ?? null;
  const [load, setLoad] = useState<CompareLoad>({ kind: "loading" });
  const [reloadToken, setReloadToken] = useState(0);
  // Counts finished requests, failed ones too: a failed refresh keeps `load` as it was, so
  // the poll below must not hang on `load` alone or one network blip would stop it for good.
  const [settled, setSettled] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [requesting, setRequesting] = useState(false);

  useEffect(() => {
    if (!from) return;
    let cancelled = false;
    backend
      .compare(from)
      .then((response) => {
        if (!cancelled) setLoad({ kind: "ready", data: response });
      })
      .catch((error: unknown) => {
        // A failed refresh keeps the comparison on screen.
        if (!cancelled) {
          setLoad((previous) =>
            previous.kind === "ready" && previous.data.from.id === from
              ? previous
              : { kind: "error", message: errorText(error), ...(error instanceof ApiError ? { status: error.status } : {}) }
          );
        }
      })
      .finally(() => {
        if (!cancelled) setSettled((count) => count + 1);
      });
    return () => {
      cancelled = true;
    };
  }, [backend, from, reloadToken]);

  const polling = load.kind === "ready" && compareNeedsPolling(load.data);
  useEffect(() => {
    if (!polling) return;
    const timer = window.setTimeout(() => setReloadToken((token) => token + 1), POLL_MS);
    return () => window.clearTimeout(timer);
  }, [polling, settled]);

  const request = async () => {
    if (!from) return;
    setRequesting(true);
    try {
      const comparison = await backend.explain(from);
      setConfirming(false);
      if (devSample) setToast("开发样例：未发起任务，几秒后显示演示说明。");
      setLoad((previous) => (previous.kind === "ready" ? { kind: "ready", data: withComparison(previous.data, comparison) } : previous));
      setReloadToken((token) => token + 1);
    } catch (error) {
      setToast(`生成说明失败：${errorText(error)}`);
    } finally {
      setRequesting(false);
    }
  };

  const ready = load.kind === "ready" && load.data.from.id === from ? load.data : null;
  const toVersion = versions?.find((version) => version.id === view.id);
  const fromVersion = versions?.find((version) => version.id === from);
  const pairFrom = ready?.from ?? fromVersion;
  const pairTo = ready?.to ?? toVersion;
  const expiredFrom = load.kind === "error" && load.status === 410 && !ready;
  const title = pairFrom && pairTo && !expiredFrom ? compareTitle(pairFrom, pairTo, versions ?? []) : "审查版本对比";
  const notice = pairFrom && pairTo && !expiredFrom ? crossGenerationNotice(pairFrom, pairTo) : null;
  // §18.3.3: a bookmarked `from` that has expired since (410); offer the default start instead.
  const fallback = expiredFrom && versions ? previousVersionOf(versions, view.id) : undefined;

  return (
    <div className="rv-compare">
      <div className="rv-eyebrow">
        <Icon name="split" />
        <Link to={`/reviews/${encodeURIComponent(view.id)}`}>MR !{view.mergeRequestIid}</Link> · 审查版本对比
      </div>
      <h1 className="rv-compare-title">{title}</h1>
      {notice ? (
        <p className="rv-compare-generation-notice" role="note">
          <Icon name="info" /> {notice}
        </p>
      ) : null}
      <div className="rv-compare-toolbar">
        {versions && toVersion ? <ComparePickers from={from} navigate={navigate} toVersion={toVersion} versions={versions} viewId={view.id} /> : null}
        {ready ? <ExplainBar onExplain={() => setConfirming(true)} response={ready} /> : null}
      </div>
      {!from ? (
        versions ? (
          <p className="rv-muted rv-compare-empty">这一轮 MR 生命周期里没有比这个版本更早、且已整理完成的版本，无法对比。</p>
        ) : null
      ) : expiredFrom ? (
        <section className="rv-card rv-compare-expired" role="alert">
          <h2>{fromVersion && versions ? `${versionName(fromVersion, versions)} 已过期删除，不能用作对比基线` : load.message}</h2>
          <p className="rv-small rv-muted">视图内容已按保留期删除，该版本仍保留在版本列表中，但不能打开或参与对比。</p>
          {fallback ? (
            <Link className="rv-compare-fallback" to={compareHref(view.id, fallback.id)}>
              改为与上一个可对比版本对比 <Icon name="arrow" />
            </Link>
          ) : null}
        </section>
      ) : load.kind === "error" && !ready ? (
        <section className="rv-card rv-compare-error" role="alert">
          <p className="rv-warn">
            <Icon name="warning" /> {load.message}
          </p>
          <button className="rv-btn" onClick={() => setReloadToken((token) => token + 1)} type="button">
            重试
          </button>
        </section>
      ) : !ready ? (
        <p className="rv-muted rv-compare-empty">正在计算两个版本的差异…</p>
      ) : (
        <>
          <ExplanationCard response={ready} />
          <StructuralCard from={ready.from.id} response={ready} to={ready.to.id} />
          <RangeDiffSection response={ready} />
          <ExplainDialog busy={requesting} estimate={ready.estimate} onClose={() => setConfirming(false)} onConfirm={() => void request()} open={confirming} />
        </>
      )}
    </div>
  );
}

function withComparison(response: ReviewViewCompareResponse, comparison: ReviewViewComparisonMeta): ReviewViewCompareResponse {
  return { ...response, comparison, capabilities: { explain: false, reason: comparison.status === "GENERATING" ? "说明正在生成" : "已有这两个版本的说明" } };
}

function ComparePickers({
  versions,
  viewId,
  toVersion,
  from,
  navigate,
}: {
  versions: ReviewViewVersion[];
  viewId: string;
  toVersion: ReviewViewVersion;
  from: string | null;
  navigate: (to: string) => void;
}) {
  const fromVersion = versions.find((version) => version.id === from);
  // Older on the left, newer on the right: a reversed pair would read「撤回」as「新增」.
  // Across generations both lists are grouped by generation; expired versions stay visible but disabled (§18.3.3).
  const fromGroups = fromOptionGroups(versions, toVersion);
  const listed = fromGroups.some((group) => group.options.some((option) => option.version.id === from));
  const toList = toOptions(versions, fromVersion, from);
  const segmented = spansGenerations(versions);
  const fromOption = ({ version, disabled }: { version: ReviewViewVersion; disabled: boolean }) => (
    <option disabled={disabled} key={version.id} value={version.id}>
      {versionLabel(version, versions)}
      {disabled ? " · 已过期" : ""}
    </option>
  );
  return (
    <div className="rv-compare-pickers">
      <label>
        <span>从</span>
        <select onChange={(event) => navigate(compareHref(viewId, event.target.value))} value={from ?? ""}>
          {fromVersion && !listed ? <option value={fromVersion.id}>{versionLabel(fromVersion, versions)}</option> : null}
          {segmented
            ? fromGroups.map((group) => (
                <optgroup key={group.label} label={group.label}>
                  {group.options.map(fromOption)}
                </optgroup>
              ))
            : fromGroups.flatMap((group) => group.options).reverse().map(fromOption)}
        </select>
        {fromVersion ? <code>{shortSha(fromVersion.headSha)}</code> : null}
      </label>
      <Icon name="arrow" />
      <label>
        <span>到</span>
        <select onChange={(event) => from && navigate(compareHref(event.target.value, from))} value={viewId}>
          {toList.includes(toVersion) ? null : <option value={toVersion.id}>{versionLabel(toVersion, versions)}</option>}
          {toList.map((version) => (
            <option key={version.id} value={version.id}>
              {versionLabel(version, versions)}
            </option>
          ))}
        </select>
        <code>{shortSha(toVersion.headSha)}</code>
      </label>
    </div>
  );
}

/** The estimate, the button and why it is off (§15.3.4, §15.9-7). */
function ExplainBar({ response, onExplain }: { response: ReviewViewCompareResponse; onExplain: () => void }) {
  const control = explainControl(response);
  if (!control.label) return null;
  return (
    <div className="rv-explain-bar">
      <span className="rv-small rv-muted">{estimateText(response.estimate)}</span>
      <button aria-describedby={control.reason ? "rv-explain-reason" : undefined} className="rv-btn rv-primary" disabled={!control.enabled} onClick={onExplain} type="button">
        {control.label}
      </button>
      {control.reason ? (
        <span className="rv-small rv-faint" id="rv-explain-reason">
          {control.reason}
        </span>
      ) : null}
    </div>
  );
}

function ComparisonMeta({ comparison }: { comparison: ReviewViewComparisonMeta }) {
  const who = triggeredByText(comparison);
  return (
    <p className="rv-compare-meta">
      {who ? <span>触发人 {who}</span> : null}
      <span>{formatTime(comparison.readyAt ?? comparison.createdAt, true)}</span>
      {comparison.tokens === null ? null : <strong>本次对比 {approxTokens(comparison.tokens)}</strong>}
    </p>
  );
}

/** The agent's explanation once READY; while it is made or after it failed, a line saying so. */
function ExplanationCard({ response }: { response: ReviewViewCompareResponse }) {
  const { comparison, explanation } = response;
  if (!comparison) return null;
  if (!explanation) {
    if (comparison.status === "GENERATING") {
      return (
        <section aria-live="polite" className="rv-card rv-explanation-card">
          <p className="rv-muted">说明正在生成，完成后自动显示。</p>
          <ComparisonMeta comparison={comparison} />
        </section>
      );
    }
    if (comparison.status === "FAILED") {
      return (
        <section className="rv-card rv-explanation-card">
          <p className="rv-warn">
            <Icon name="warning" /> 说明生成失败{comparison.statusReason ? `：${comparison.statusReason}` : ""}
          </p>
          <ComparisonMeta comparison={comparison} />
        </section>
      );
    }
    return null;
  }
  const evidence = new Map(explanation.evidence.map((entry) => [entry.id, entry]));
  return (
    <section aria-label="版本对比说明" className="rv-card rv-explanation-card">
      <div className="rv-card-heading">
        <h2>版本对比说明</h2>
      </div>
      <p className="rv-explanation-summary">{explanation.summary}</p>
      <ComparisonMeta comparison={comparison} />
      {explanation.items.map((item, position) => (
        <div className="rv-explanation-item" key={`${item.title}-${position}`}>
          <h3>{item.title}</h3>
          <p className="rv-muted">{item.detail}</p>
          {item.unitIds.length > 0 || item.evidenceIds.length > 0 ? (
            <div className="rv-explanation-refs">
              {item.unitIds.map((unitId) => (
                <UnitChip key={unitId} unit={unitRefOf(response, unitId)} unitId={unitId} viewId={viewOfUnit(response, unitId)} />
              ))}
              {item.evidenceIds.map((id) => {
                const entry = evidence.get(id);
                return entry ? (
                  <span className={entry.verification === "unverified" ? "rv-evidence-chip rv-unverified" : "rv-evidence-chip"} key={id}>
                    <Icon name={entry.kind} />
                    {entry.label}
                    {entry.verification === "unverified" ? " · 未核实" : null}
                  </span>
                ) : null;
              })}
            </div>
          ) : null}
        </div>
      ))}
    </section>
  );
}

/** An explanation names units of either version; the newer one wins when both have the id. */
function unitRefOf(response: ReviewViewCompareResponse, unitId: string): ReviewViewUnitRef | undefined {
  const rows = response.structural.units;
  return rows.find((row) => row.to?.unitId === unitId)?.to ?? rows.find((row) => row.from?.unitId === unitId)?.from;
}

function viewOfUnit(response: ReviewViewCompareResponse, unitId: string): string {
  return response.structural.units.some((row) => row.to?.unitId === unitId) ? response.to.id : response.from.id;
}

function UnitChip({ unit, unitId, viewId }: { unit: ReviewViewUnitRef | undefined; unitId: string; viewId: string }) {
  return (
    <a className="rv-unit-chip" href={unitHref(viewId, unitId)}>
      <code>{unitId}</code>
      {unit ? <span>{unit.title}</span> : null}
    </a>
  );
}

function PairedRow({ row, from, to, sources }: { row: ReviewViewUnitDiff; from: string; to: string; sources: string[] | undefined }) {
  const target = row.to!;
  const similarity = similarityText(row.similarity);
  const changes = (row.changes ?? []).filter((change) => change.field !== "title");
  const retitled = row.changes?.some((change) => change.field === "title");
  return (
    <li className="rv-structural-pair">
      <div className="rv-structural-line">
        <UnitChip unit={target} unitId={target.unitId} viewId={to} />
        {similarity ? <span className="rv-small rv-faint">{similarity}</span> : null}
      </div>
      {sources && sources.length > 1 ? (
        <p className="rv-small rv-faint">
          合并来源：<code>{target.unitId}</code> ← 旧 {sources.map((unitId, index) => (
            <span key={unitId}>
              {index > 0 ? " + " : ""}
              <a href={unitHref(from, unitId)}>
                <code>{unitId}</code>
              </a>
            </span>
          ))}
        </p>
      ) : row.from && (row.from.unitId !== target.unitId || retitled) ? (
        <p className="rv-small rv-faint">
          上一版：<a href={unitHref(from, row.from.unitId)}><code>{row.from.unitId}</code></a> {retitled ? row.from.title : ""}
        </p>
      ) : null}
      {changes.length > 0 ? (
        <p className="rv-structural-changes">
          {changes.map((change) => (
            <span key={change.field}>
              {FIELD_LABELS[change.field]}：{fieldValueText(change.field, change.before)} → {fieldValueText(change.field, change.after)}
            </span>
          ))}
        </p>
      ) : null}
    </li>
  );
}

const PAIRED_VISIBLE = 3;

function StructuralCard({ response, from, to }: { response: ReviewViewCompareResponse; from: string; to: string }) {
  const { structural } = response;
  const sections = structuralSections(structural);
  const paired = (rows: ReviewViewUnitDiff[]) =>
    rows.map((row) => <PairedRow from={from} key={`${row.from?.unitId}-${row.to!.unitId}`} row={row} sources={mergeSourcesOf(structural, row.to!.unitId)} to={to} />);
  return (
    <section aria-label="单元变化" className="rv-card rv-structural-card">
      <div className="rv-card-heading">
        <h2>单元变化</h2>
        <span className="rv-small rv-faint">服务端计算 · 0 token</span>
      </div>
      <div className="rv-structural-row">
        <span className="rv-structural-label">新增 {sections.added.length}</span>
        <div className="rv-structural-chips">
          {sections.added.length === 0 ? <span className="rv-faint">无</span> : sections.added.map((row) => <UnitChip key={row.to!.unitId} unit={row.to} unitId={row.to!.unitId} viewId={to} />)}
        </div>
      </div>
      <div className="rv-structural-row">
        <span className="rv-structural-label">对应 {sections.paired.length}</span>
        <div>
          <ul className="rv-structural-list">{paired(sections.paired.slice(0, PAIRED_VISIBLE))}</ul>
          {sections.paired.length > PAIRED_VISIBLE ? (
            <details className="rv-structural-more">
              <summary className="rv-expand-title">
                <Icon className="rv-chevron" name="chevron" />
                展开其余 {sections.paired.length - PAIRED_VISIBLE} 个对应单元的相似度与来源
              </summary>
              <ul className="rv-structural-list">{paired(sections.paired.slice(PAIRED_VISIBLE))}</ul>
            </details>
          ) : null}
        </div>
      </div>
      {sections.merged.length > 0 ? (
        <div className="rv-structural-row">
          <span className="rv-structural-label">并入 {sections.merged.length}</span>
          <details className="rv-structural-more rv-structural-merged">
            <summary className="rv-expand-title">
              <Icon className="rv-chevron" name="chevron" />
              {sections.merged.length} 个旧单元没有自己的对应，改动并入了新单元
            </summary>
            <ul className="rv-structural-list">
              {sections.merged.map((row) => (
                <li key={row.from!.unitId}>
                  <UnitChip unit={row.from} unitId={row.from!.unitId} viewId={from} />
                  <span className="rv-small rv-faint">
                    {" "}
                    →{" "}
                    {(row.into ?? []).map((unitId, index) => (
                      <span key={unitId}>
                        {index > 0 ? "、" : ""}
                        <a href={unitHref(to, unitId)}>
                          <code>{unitId}</code>
                        </a>
                      </span>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        </div>
      ) : null}
      {structural.splits.length > 0 ? (
        <div className="rv-structural-row">
          <span className="rv-structural-label">拆分 {structural.splits.length}</span>
          <ul className="rv-structural-list">
            {structural.splits.map((split) => (
              <li key={split.fromUnitId}>
                旧 <a href={unitHref(from, split.fromUnitId)}><code>{split.fromUnitId}</code></a> →{" "}
                {split.toUnitIds.map((unitId, index) => (
                  <span key={unitId}>
                    {index > 0 ? " + " : ""}
                    <a href={unitHref(to, unitId)}>
                      <code>{unitId}</code>
                    </a>
                  </span>
                ))}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="rv-structural-row">
        <span className="rv-structural-label">无后继 {sections.removed.length}</span>
        <div className="rv-structural-chips">
          {sections.removed.length === 0 ? <span className="rv-faint">无</span> : sections.removed.map((row) => <UnitChip key={row.from!.unitId} unit={row.from} unitId={row.from!.unitId} viewId={from} />)}
        </div>
      </div>
      <p className="rv-small rv-faint rv-structural-source">{MATCH_SOURCE_TEXT[structural.matchSource]}</p>
    </section>
  );
}

function RangeLines({ title, lines }: { title: string; lines: ReviewViewRangeDiffLine[] }) {
  if (lines.length === 0) return null;
  return (
    <div className="rv-range-lines">
      <strong>{title}</strong>
      <pre>
        {lines.map((line, index) => (
          <code className={line.kind === "add" ? "rv-range-add" : "rv-range-del"} key={index}>
            {line.kind === "add" ? "+" : "−"} {line.text}
            {line.count > 1 ? <span className="rv-faint"> ×{line.count}</span> : null}
            {"\n"}
          </code>
        ))}
      </pre>
    </div>
  );
}

function RangeFile({ file }: { file: ReviewViewRangeDiffFile }) {
  const status = rangeStatusText(file);
  return (
    <details className="rv-range-file">
      <summary>
        <Icon className="rv-chevron" name="chevron" />
        <code className="rv-range-path" title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>
          {file.path}
        </code>
        {status ? <span className="rv-range-badge">{status}</span> : null}
        <span className="rv-range-stats">
          <span className="rv-range-add">+{file.addedLines}</span> <span className="rv-range-del">−{file.revertedLines}</span>
        </span>
      </summary>
      <div className="rv-range-body">
        <RangeLines lines={file.added} title="本版新增的改动行" />
        <RangeLines lines={file.reverted} title="本版撤回的改动行" />
        {file.added.length === 0 && file.reverted.length === 0 ? <p className="rv-small rv-faint">快照里没有可比较的改动行。</p> : null}
        {file.linesOmitted ? <p className="rv-small rv-faint">行列表只显示前 200 行，上方计数是完整的。</p> : null}
      </div>
    </details>
  );
}

function RangeDiffSection({ response }: { response: ReviewViewCompareResponse }) {
  const { rangeDiff } = response;
  return (
    <section aria-label="range-diff" className="rv-range-diff">
      <div className="rv-section-heading">
        <h2>range-diff</h2>
        <span className="rv-small rv-faint">{rangeDiffHeadline(rangeDiff)}</span>
      </div>
      <p className="rv-small rv-muted">比较两版 MR 的补丁本身，rebase 不影响结果。「+」是改动行，「−」是删除行；新增指这一版补丁多出来的，撤回指上一版补丁有、这一版没有的。</p>
      {rangeDiff.files.length === 0 ? (
        <p className="rv-muted">两个版本的补丁相同。</p>
      ) : (
        <div className="rv-range-files">
          {rangeDiff.files.map((file) => (
            <RangeFile file={file} key={`${file.oldPath ?? ""}${file.path}`} />
          ))}
        </div>
      )}
    </section>
  );
}

/** The confirmation before tokens are spent: the estimate again, who is recorded, and that a pair runs once. */
function ExplainDialog({
  open,
  busy,
  estimate,
  onClose,
  onConfirm,
}: {
  open: boolean;
  busy: boolean;
  estimate: ReviewViewCompareResponse["estimate"];
  onClose: () => void;
  onConfirm: () => void;
}) {
  const ref = useModalDialog(open, onClose);
  return (
    <dialog aria-labelledby="rv-explain-title" className="rv-explain-dialog" ref={ref}>
      <div className="rv-dialog-head">
        <h2 id="rv-explain-title">生成版本对比说明</h2>
        <button aria-label="关闭" className="rv-icon-btn" onClick={() => ref.current?.close()} type="button">
          <Icon name="close" />
        </button>
      </div>
      <div className="rv-dialog-body">
        <p>
          预计消耗：<strong>{estimate.tokens === null ? "暂无历史数据，无法预估" : `${approxTokens(estimate.tokens)}（本项目最近 ${estimate.samples} 次的中位数）`}</strong>
        </p>
        <ul className="rv-explain-notes">
          <li>会以你的身份记录触发人</li>
          <li>同一对版本只生成一次，之后直接复用</li>
        </ul>
        <div className="rv-dialog-foot">
          <button className="rv-btn" onClick={() => ref.current?.close()} type="button">
            取消
          </button>
          <button className="rv-btn rv-primary" disabled={busy} onClick={onConfirm} type="button">
            {busy ? "正在提交…" : "确认生成"}
          </button>
        </div>
      </div>
    </dialog>
  );
}
