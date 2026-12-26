import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import type {
  DiffFile,
  ReviewViewI18nKeyEntry,
  ReviewViewI18nOccurrence,
  ReviewViewI18nSnapshot,
} from "@ci-agent/shared";

import { copyText } from "../../lib/clipboard.ts";
import {
  activeI18nLocale,
  frameworkDisplayName,
  inlineBadgeDisplay,
  overviewMissingGroups,
  statusDisplayLabel,
} from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { blobUrl, type ReviewIndex } from "./model.ts";
import { filesSearch, unitSearch } from "./navigation.ts";
import { tip } from "./Tooltip.tsx";

// ---------------------------------------------------------------------------
// Card state controller
// ---------------------------------------------------------------------------

export interface ActiveI18nCard {
  occurrence: ReviewViewI18nOccurrence;
  entry: ReviewViewI18nKeyEntry | undefined;
  anchor: HTMLElement;
  rect: DOMRect;
  pinned: boolean;
}

export interface I18nCardController {
  active: ActiveI18nCard | null;
  openHover: (occurrence: ReviewViewI18nOccurrence, entry: ReviewViewI18nKeyEntry | undefined, anchor: HTMLElement) => void;
  togglePin: (occurrence: ReviewViewI18nOccurrence, entry: ReviewViewI18nKeyEntry | undefined, anchor: HTMLElement) => void;
  scheduleClose: () => void;
  cancelClose: () => void;
  close: () => void;
}

export function useI18nCard(): I18nCardController {
  const [active, setActive] = useState<ActiveI18nCard | null>(null);
  const closeTimer = useRef<number | null>(null);

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const close = useCallback(() => {
    cancelClose();
    setActive(null);
  }, [cancelClose]);

  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimer.current = window.setTimeout(() => {
      setActive((current) => (current && !current.pinned ? null : current));
    }, 180);
  }, [cancelClose]);

  const openHover = useCallback(
    (occurrence: ReviewViewI18nOccurrence, entry: ReviewViewI18nKeyEntry | undefined, anchor: HTMLElement) => {
      cancelClose();
      const rect = anchor.getBoundingClientRect();
      setActive((current) => {
        if (current?.pinned) return current;
        return { occurrence, entry, anchor, rect, pinned: false };
      });
    },
    [cancelClose],
  );

  const togglePin = useCallback(
    (occurrence: ReviewViewI18nOccurrence, entry: ReviewViewI18nKeyEntry | undefined, anchor: HTMLElement) => {
      cancelClose();
      const rect = anchor.getBoundingClientRect();
      setActive((current) => {
        if (
          current?.pinned &&
          current.occurrence.fileId === occurrence.fileId &&
          current.occurrence.line === occurrence.line &&
          current.occurrence.col === occurrence.col &&
          current.occurrence.key === occurrence.key
        ) {
          return null;
        }
        return { occurrence, entry, anchor, rect, pinned: true };
      });
    },
    [cancelClose],
  );

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("keydown", onKeyDown);
    // Folding a block removes its badge without firing mouseleave, even for pinned cards.
    const observer = new ResizeObserver(() => {
      if (!active.anchor.getClientRects().length) close();
    });
    observer.observe(active.anchor);
    return () => {
      observer.disconnect();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [active, close]);

  useEffect(() => () => cancelClose(), [cancelClose]);

  return useMemo(
    () => ({ active, openHover, togglePin, scheduleClose, cancelClose, close }),
    [active, openHover, togglePin, scheduleClose, cancelClose, close],
  );
}

// ---------------------------------------------------------------------------
// DiffToolbar controls
// ---------------------------------------------------------------------------

export function I18nToolbarControls({
  snapshot,
  enabled,
  locale,
  onToggle,
  onLocaleChange,
}: {
  snapshot: ReviewViewI18nSnapshot;
  enabled: boolean;
  locale: string;
  onToggle: (next: boolean) => void;
  onLocaleChange: (locale: string) => void;
}) {
  const missingTotal = snapshot.stats.missingKeys + snapshot.stats.partialKeys;
  return (
    <div aria-label="国际化预览" className="rv-i18n-controls" role="group">
      <button
        aria-pressed={enabled}
        className={`rv-i18n-toggle${missingTotal > 0 ? " rv-i18n-has-missing" : ""}`}
        onClick={() => onToggle(!enabled)}
        {...tip(enabled ? "关闭代码行内 i18n 译文预览" : "开启代码行内 i18n 译文预览")}
        type="button"
      >
        <span>i18n</span>
        {missingTotal > 0 ? (
          <span className="rv-i18n-toolbar-badge">{missingTotal} 缺失</span>
        ) : (
          <span className="rv-i18n-toolbar-count">{snapshot.stats.totalKeys}</span>
        )}
      </button>
      {enabled && snapshot.locales.length > 1 ? (
        <select
          aria-label="选择 i18n 预览语言"
          className="rv-i18n-locale-select"
          onChange={(event) => onLocaleChange(event.target.value)}
          value={locale}
        >
          {snapshot.locales.map((code) => (
            <option key={code} value={code}>
              {code}
            </option>
          ))}
        </select>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Inline badge inside diff code line
// ---------------------------------------------------------------------------

export function I18nInlineBadge({
  occurrence,
  entry,
  locale,
  onHover,
  onLeave,
  onPin,
}: {
  occurrence: ReviewViewI18nOccurrence;
  entry: ReviewViewI18nKeyEntry | undefined;
  locale: string;
  onHover: (occurrence: ReviewViewI18nOccurrence, entry: ReviewViewI18nKeyEntry | undefined, anchor: HTMLElement) => void;
  onLeave: () => void;
  onPin: (occurrence: ReviewViewI18nOccurrence, entry: ReviewViewI18nKeyEntry | undefined, anchor: HTMLElement) => void;
}) {
  const display = inlineBadgeDisplay(occurrence, entry, locale);
  return (
    <button
      aria-haspopup="dialog"
      aria-label={`i18n ${occurrence.key}：${display.label}${display.missingBadge ? `（${display.missingBadge}）` : ""}`}
      className={`rv-i18n-pill rv-i18n-${display.status}`}
      onClick={(event) => {
        event.stopPropagation();
        onPin(occurrence, entry, event.currentTarget);
      }}
      onMouseEnter={(event) => onHover(occurrence, entry, event.currentTarget)}
      onMouseLeave={onLeave}
      type="button"
    >
      <span className="rv-i18n-pill-text">{display.label}</span>
      {display.missingBadge ? <span className="rv-i18n-pill-warn">{display.missingBadge}</span> : null}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Floating detail card (Portal)
// ---------------------------------------------------------------------------

export function I18nHoverCardLayer({
  snapshot,
  controller,
  projectUrl,
  headSha,
}: {
  snapshot: ReviewViewI18nSnapshot | undefined;
  controller: I18nCardController;
  projectUrl: string;
  headSha: string;
}) {
  const { active, cancelClose, scheduleClose, close } = controller;
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [active?.occurrence.key]);

  if (!snapshot || !active) return null;

  const { occurrence, entry, rect, pinned } = active;
  const cardWidth = 420;
  const margin = 12;
  const left = Math.max(margin, Math.min(rect.left, window.innerWidth - cardWidth - margin));
  const preferBelow = rect.bottom + 240 < window.innerHeight;
  const top = preferBelow ? rect.bottom + 6 : Math.max(margin, rect.top - 220);

  const handleCopy = () => {
    void copyText(occurrence.key).then((ok) => {
      if (ok) {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1600);
      }
    });
  };

  return createPortal(
    <div
      aria-label={`i18n 详情 ${occurrence.key}`}
      className={`rv-i18n-card${pinned ? " rv-i18n-card-pinned" : ""}`}
      onMouseEnter={cancelClose}
      onMouseLeave={scheduleClose}
      role="dialog"
      style={{ top, left, width: cardWidth }}
    >
      <div className="rv-i18n-card-head">
        <div className="rv-i18n-card-title">
          <code className="rv-i18n-card-key">{occurrence.key}</code>
          <span className={`rv-i18n-status-tag rv-i18n-${occurrence.dynamic ? "dynamic" : (entry?.status ?? "missing")}`}>
            {statusDisplayLabel(occurrence.dynamic ? "dynamic" : (entry?.status ?? "missing"))}
          </span>
        </div>
        <div className="rv-i18n-card-actions">
          <button className="rv-i18n-icon-btn" onClick={handleCopy} type="button">
            {copied ? "已复制" : "复制 Key"}
          </button>
          {pinned ? (
            <button aria-label="关闭 i18n 卡片" className="rv-i18n-icon-btn" onClick={close} type="button">
              ✕
            </button>
          ) : null}
        </div>
      </div>

      {occurrence.dynamic ? (
        <div className="rv-i18n-card-note">
          检测到动态表达式（<code>{occurrence.callee}</code>），静态分析无法穷举全部运行时 Key，不计入缺失告警。
        </div>
      ) : snapshot.locales.length === 0 ? (
        <div className="rv-i18n-card-note">未在仓库中发现可解析的语言文件。</div>
      ) : (
        <div className="rv-i18n-card-table">
          {snapshot.locales.map((locale) => {
            const tr = entry?.translations[locale];
            const missing = !tr || !tr.value;
            return (
              <div className={`rv-i18n-card-row${missing ? " rv-i18n-row-missing" : ""}`} key={locale}>
                <span className="rv-i18n-card-locale">{locale}</span>
                <div className="rv-i18n-card-val">
                  {missing ? (
                    <span className="rv-i18n-missing-label">缺失翻译</span>
                  ) : (
                    <span>{tr.value}</span>
                  )}
                  {tr?.change ? (
                    <span className={`rv-i18n-change-chip rv-i18n-change-${tr.change}`}>
                      {tr.change === "added" ? "本 MR 新增" : "本 MR 修改"}
                    </span>
                  ) : null}
                </div>
                <div className="rv-i18n-card-src">
                  {tr?.path ? (
                    <a
                      href={blobUrl(projectUrl, headSha, tr.path, tr.line)}
                      rel="noopener noreferrer"
                      target="_blank"
                    >
                      {tr.path.split("/").pop()}
                      {tr.line ? `:${tr.line}` : ""}
                    </a>
                  ) : (
                    <span className="rv-faint">—</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// Overview section
// ---------------------------------------------------------------------------

function lineSearch(base: string, line: number, side: "new" | "old" = "new"): string {
  return `${base}&side=${side}&line=${line}`;
}

export function I18nOverviewSection({
  snapshot,
  files,
  index,
  depth,
  projectUrl,
  headSha,
}: {
  snapshot: ReviewViewI18nSnapshot;
  files: readonly DiffFile[];
  index: ReviewIndex;
  depth: string;
  projectUrl: string;
  headSha: string;
}) {
  const [filter, setFilter] = useState<"all" | "missing" | "complete">("all");
  const missingGroups = useMemo(
    () => overviewMissingGroups(snapshot, files, index.unitByHunkId),
    [snapshot, files, index.unitByHunkId],
  );
  const allEntries = useMemo(
    () => Object.values(snapshot.keys).sort((a, b) => a.key.localeCompare(b.key)),
    [snapshot.keys],
  );
  const filteredEntries = useMemo(() => {
    if (filter === "missing") return allEntries.filter((e) => e.status === "missing" || e.status === "partial");
    if (filter === "complete") return allEntries.filter((e) => e.status === "complete");
    return allEntries;
  }, [allEntries, filter]);

  const missingCount = snapshot.stats.missingKeys + snapshot.stats.partialKeys;
  const defaultLoc = activeI18nLocale(snapshot, null);

  return (
    <section className="rv-overview-section rv-i18n-overview">
      <div className="rv-section-heading">
        <div>
          <h2>国际化（i18n）检查</h2>
          <span className="rv-small rv-faint">
            框架：{snapshot.frameworks.map(frameworkDisplayName).join(" / ")} · 配置来源：
            {snapshot.configSource === "i18n-ally" ? ".vscode/settings.json (i18n-ally)" : "自动识别"}
            {snapshot.truncated ? " · 已按上限截断" : ""}
          </span>
        </div>
        {snapshot.stats.addedMissingKeys > 0 ? (
          <span className="rv-i18n-overview-alert">
            <Icon name="warning" />
            本次新增行含 {snapshot.stats.addedMissingKeys} 个缺失 Key
          </span>
        ) : missingCount === 0 && snapshot.localeParityGaps.length === 0 ? (
          <span className="rv-i18n-overview-ok">
            <Icon name="check" />
            本次涉及 Key 翻译完整
          </span>
        ) : null}
      </div>

      <dl className="rv-route-stats">
        <div>
          <dt>涉及 i18n Key</dt>
          <dd>
            {snapshot.stats.totalKeys}
            <span> 个{snapshot.stats.dynamicKeys > 0 ? `（另有 ${snapshot.stats.dynamicKeys} 个动态）` : ""}</span>
          </dd>
        </div>
        <div>
          <dt>已完整翻译</dt>
          <dd>
            {snapshot.stats.completeKeys}
            <span> 个</span>
          </dd>
        </div>
        <div>
          <dt>缺失 / 部分缺失</dt>
          <dd className={missingCount > 0 ? "rv-i18n-stat-warn" : undefined}>
            {missingCount}
            <span>
              {" "}
              个（完全缺失 {snapshot.stats.missingKeys} / 部分 {snapshot.stats.partialKeys}）
            </span>
          </dd>
        </div>
        <div>
          <dt>识别语言</dt>
          <dd>
            {snapshot.locales.length}
            <span> 种（{snapshot.locales.join("、") || "无"}）</span>
          </dd>
        </div>
      </dl>

      {missingGroups.length > 0 ? (
        <details className="rv-i18n-details" open>
          <summary className="rv-i18n-summary">
            <Icon name="warning" />
            <span>缺失与不完整翻译（按代码文件）</span>
            <span className="rv-count">{missingCount}</span>
            <Icon className="rv-reason-chevron" name="chevron" />
          </summary>
          <div className="rv-overview-diags">
            {missingGroups.map((group) => (
              <Fragment key={group.fileId}>
                <div className="rv-overview-diag-file">{group.path}</div>
                {group.items.map(({ occurrence, entry, hunkId, unitId }, idx) => {
                  const base = unitId
                    ? unitSearch(unitId, depth, hunkId)
                    : filesSearch(group.fileId, hunkId);
                  return (
                    <Link
                      className="rv-overview-diag-item rv-i18n-missing-item"
                      key={`${occurrence.line}-${occurrence.key}-${idx}`}
                      to={lineSearch(base, occurrence.line, "new")}
                    >
                      <span className="rv-mono">L{occurrence.line}</span>
                      <span className={`rv-i18n-status-tag rv-i18n-${entry.status}`}>
                        {entry.status === "missing" ? "完全缺失" : "部分缺失"}
                      </span>
                      <code>{entry.key}</code>
                      <span className="rv-i18n-missing-locales">
                        缺：{entry.missingLocales.join(", ")}
                      </span>
                      {occurrence.added ? <span className="rv-diag-new">本次新增</span> : null}
                    </Link>
                  );
                })}
              </Fragment>
            ))}
          </div>
        </details>
      ) : null}

      {snapshot.localeParityGaps.length > 0 ? (
        <details className="rv-i18n-details" open>
          <summary className="rv-i18n-summary">
            <Icon name="info" />
            <span>语言文件变更漏翻检查（仅在部分语言新增的 Key）</span>
            <span className="rv-count">{snapshot.localeParityGaps.length}</span>
            <Icon className="rv-reason-chevron" name="chevron" />
          </summary>
          <div className="rv-i18n-parity-list">
            {snapshot.localeParityGaps.map((gap) => (
              <div className="rv-i18n-parity-row" key={gap.key}>
                <code>{gap.key}</code>
                <span className="rv-small rv-muted">已新增：{gap.addedInLocales.join(", ")}</span>
                <span className="rv-i18n-missing-locales">漏翻：{gap.missingInLocales.join(", ")}</span>
                <a
                  className="rv-route-code"
                  href={blobUrl(projectUrl, headSha, gap.sourcePath, gap.sourceLine)}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {gap.sourcePath}
                  {gap.sourceLine ? `:${gap.sourceLine}` : ""}
                </a>
              </div>
            ))}
          </div>
        </details>
      ) : null}

      <details className="rv-i18n-details">
        <summary className="rv-i18n-summary">
          <Icon name="code" />
          <span>翻译文件与语言映射关系</span>
          <span className="rv-count">{snapshot.localeFiles.length}</span>
          <Icon className="rv-reason-chevron" name="chevron" />
        </summary>
        <div className="rv-i18n-file-map">
          {snapshot.localeFiles.map((lf) => (
            <div className="rv-i18n-file-row" key={`${lf.locale}:${lf.path}`}>
              <span className="rv-i18n-card-locale">{lf.locale}</span>
              <a
                className="rv-route-code"
                href={blobUrl(projectUrl, headSha, lf.path)}
                rel="noopener noreferrer"
                target="_blank"
              >
                {lf.path}
              </a>
              {lf.namespace ? <span className="rv-i18n-ns-chip">ns: {lf.namespace}</span> : null}
              <span className="rv-small rv-faint">{lf.format}</span>
              {lf.changedInDiff ? <span className="rv-diag-new">本 MR 修改</span> : null}
            </div>
          ))}
        </div>
      </details>

      {allEntries.length > 0 ? (
        <details className="rv-i18n-details">
          <summary className="rv-i18n-summary">
            <Icon name="layers" />
            <span>本次涉及全部 i18n Key 译文对照</span>
            <span className="rv-count">{allEntries.length}</span>
            <Icon className="rv-reason-chevron" name="chevron" />
          </summary>
          <div className="rv-i18n-filter-bar">
            {(["all", "missing", "complete"] as const).map((tab) => (
              <button
                aria-pressed={filter === tab}
                className={`rv-i18n-filter-btn${filter === tab ? " rv-active" : ""}`}
                key={tab}
                onClick={() => setFilter(tab)}
                type="button"
              >
                {tab === "all" ? `全部 (${allEntries.length})` : tab === "missing" ? `仅缺失 (${missingCount})` : `仅完整 (${snapshot.stats.completeKeys})`}
              </button>
            ))}
          </div>
          <div className="rv-i18n-matrix-wrap">
            <table className="rv-i18n-matrix">
              <thead>
                <tr>
                  <th>Key</th>
                  <th>状态</th>
                  {snapshot.locales.map((loc) => (
                    <th key={loc}>
                      {loc}
                      {loc === defaultLoc ? " (默认)" : ""}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filteredEntries.map((entry) => (
                  <tr key={entry.key}>
                    <td>
                      <code>{entry.key}</code>
                    </td>
                    <td>
                      <span className={`rv-i18n-status-tag rv-i18n-${entry.status}`}>
                        {statusDisplayLabel(entry.status)}
                      </span>
                    </td>
                    {snapshot.locales.map((loc) => {
                      const tr = entry.translations[loc];
                      return (
                        <td className={!tr?.value ? "rv-i18n-cell-missing" : undefined} key={loc}>
                          {tr?.value ? tr.value : "缺失"}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ) : null}
    </section>
  );
}
