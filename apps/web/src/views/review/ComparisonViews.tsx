import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { DiffSnapshot, ReviewViewCommit, ReviewViewViewerCarry } from "@ci-agent/shared";

import { commitComparison, commitsBetween, comparisonSearch, selectableFrom, selectableTo, shortSha, type Comparison } from "./comparison.ts";
import { Icon } from "./icons.tsx";
import { tip } from "./Tooltip.tsx";
import { formatTime } from "./model.ts";

/**
 * docs/design/review-view-design.md §19.3.1 the file view's version switch
 * (above the file list in the sidebar:「比较 [从] → [到]」, quick buttons,
 * a caption) and the comparison's header, bar and loading states.
 */

type Ends = { fromSha: string; toSha: string };

function endsOf(comparison: Comparison | null, full: Pick<DiffSnapshot, "baseSha" | "headSha">): Ends {
  return comparison ? { fromSha: comparison.fromSha, toSha: comparison.toSha } : { fromSha: full.baseSha, toSha: full.headSha };
}

function commitLabel(commits: readonly ReviewViewCommit[], sha: string, full: Pick<DiffSnapshot, "baseSha" | "headSha">): string {
  if (sha === full.baseSha) return "MR 基线";
  const commit = commits.find((candidate) => candidate.sha === sha);
  return commit ? shortSha(commit.sha) : shortSha(sha);
}

function relative(iso: string): string {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} 小时前`;
  if (minutes < 2 * 24 * 60) return "昨天";
  return formatTime(iso, false);
}

function CommitRow({ commit, latest }: { commit: ReviewViewCommit; latest: boolean }) {
  return (
    <span className="rv-vswitch-commit">
      <span className="rv-vswitch-commit-line">
        <code className="rv-sha">{shortSha(commit.sha)}</code>
        <span className="rv-vswitch-commit-title">{commit.title}</span>
        {commit.merge ? <span className="rv-mini-badge">merge</span> : null}
        {latest ? <span className="rv-mini-badge">最新</span> : null}
      </span>
      <span className="rv-vswitch-commit-meta">
        <span>
          {commit.authorName} · {relative(commit.authoredAt)}
        </span>
        <span>
          <span className="rv-ok">+{commit.additions}</span> <span className="rv-danger">−{commit.deletions}</span>
        </span>
      </span>
    </span>
  );
}

interface MenuOption {
  key: string;
  disabled: boolean;
  selected: boolean;
  content: JSX.Element;
  onPick: () => void;
}

/** A small popover listbox; closes on pick, Escape or a click outside. */
function VersionMenu({ label, value, title, options }: { label: string; value: string; title: string; options: MenuOption[] }) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  // The sidebar clips overflow: the menu is fixed, placed under its trigger, kept inside the window.
  const place = () => {
    const rect = root.current?.getBoundingClientRect();
    if (rect) setAt({ left: Math.max(8, Math.min(rect.left, window.innerWidth - 428)), top: rect.bottom + 4 });
  };
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  return (
    <div className="rv-vswitch-select" ref={root}>
      <button
        aria-expanded={open}
        aria-haspopup="listbox"
        className="rv-vswitch-trigger"
        onClick={() => {
          place();
          setOpen((current) => !current);
        }}
        type="button"
      >
        <span className="rv-vswitch-trigger-label">{label}</span>
        <code className="rv-vswitch-trigger-value">{value}</code>
        <Icon className="rv-chevron" name="down" />
      </button>
      {open ? (
        <div aria-label={title} className="rv-vswitch-menu" role="listbox" style={at ? { left: at.left, top: at.top } : undefined}>
          <div className="rv-vswitch-menu-title">{title}</div>
          {options.map((option) => (
            <button
              aria-disabled={option.disabled}
              aria-selected={option.selected}
              className={option.selected ? "rv-vswitch-option rv-is-selected" : "rv-vswitch-option"}
              disabled={option.disabled}
              key={option.key}
              onClick={() => {
                option.onPick();
                setOpen(false);
              }}
              role="option"
              type="button"
            >
              <span className="rv-vswitch-check">{option.selected ? <Icon name="check" /> : null}</span>
              {option.content}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * §19.3.1a picking 从 or 到 keeps the popover open, but the new range remounts
 * the whole workspace (its key follows the comparison), and this component
 * with it: the pick leaves a note here that the next mount, within a moment,
 * opens the popover again.
 */
const REOPEN_WINDOW_MS = 3000;
let reopenAfterPick = 0;

export function markPopoverReopen(now = Date.now()): void {
  reopenAfterPick = now;
}

/** Whether this mount follows a 从 / 到 pick. Read-only (StrictMode renders twice); the mounted switch clears it. */
export function popoverReopenPending(now = Date.now()): boolean {
  return reopenAfterPick > 0 && now - reopenAfterPick <= REOPEN_WINDOW_MS;
}

export function clearPopoverReopen(): void {
  reopenAfterPick = 0;
}

/**
 * §19.3.1 the file view's version switch, one row above the file list (§19.3.1a):
 *「全部改动 N | 上次以来 +N」one click away, and「⋯」opening a popover with
 * 从 / 到 and the single commits. A range of the reader's own choosing adds a
 * line under the row (its ends, commits and files, × back to everything).
 */
export function VersionSwitch({ full, comparison, fileCount, since = null, loading = false, beforeChange }: {
  full: DiffSnapshot;
  comparison: Comparison | null;
  fileCount: number;
  since?: Comparison | null;
  loading?: boolean;
  beforeChange?: () => void;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const commits = full.commits ?? [];
  const [open, setOpen] = useState(() => popoverReopenPending());
  useEffect(clearPopoverReopen, []);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const root = useRef<HTMLElement>(null);
  const place = () => {
    const rect = root.current?.getBoundingClientRect();
    // The popover is fixed: it may reach past the sidebar's right edge, kept inside the window.
    if (rect) setAt({ left: Math.max(8, Math.min(rect.left, window.innerWidth - 348)), top: rect.top + 40 });
  };
  // Reopened after a remount: placed once the row is laid out.
  useLayoutEffect(() => {
    if (open && !at) place();
  }, [open, at]);
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent) {
        if (event.key !== "Escape") return;
        // A 从 / 到 menu open inside takes this Esc first.
        if (root.current?.querySelector(".rv-vswitch-menu")) return;
        setOpen(false);
        root.current?.querySelector<HTMLElement>(".rv-vswitch-more")?.focus();
      } else if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  if (commits.length === 0) return null;
  const ends = endsOf(comparison, full);
  const go = (next: Ends & { commit?: string | null }) => {
    const target = next.fromSha === full.baseSha && next.toSha === full.headSha ? null : { fromSha: next.fromSha, toSha: next.toSha, commit: next.commit ?? null };
    beforeChange?.();
    setSearchParams(comparisonSearch(searchParams, target));
  };
  const head = commits.at(-1);
  const newestFirst = [...commits].reverse();
  const fromOptions: MenuOption[] = [
    {
      key: "base",
      disabled: false,
      selected: ends.fromSha === full.baseSha,
      content: (
        <span className="rv-vswitch-commit">
          <span className="rv-vswitch-commit-line">
            <code className="rv-sha">target</code>
            <span className="rv-vswitch-commit-title">MR 基线</span>
          </span>
          <span className="rv-vswitch-commit-meta">目标分支，MR 开始之前</span>
        </span>
      ),
      onPick: () => go({ fromSha: full.baseSha, toSha: ends.toSha }),
    },
    ...newestFirst.map((commit) => ({
      key: commit.sha,
      disabled: !selectableFrom(commits, ends.toSha, commit.sha),
      selected: ends.fromSha === commit.sha,
      content: <CommitRow commit={commit} latest={commit === head} />,
      onPick: () => go({ fromSha: commit.sha, toSha: ends.toSha }),
    })),
  ];
  const fromIsBase = ends.fromSha === full.baseSha;
  const toOptions: MenuOption[] = newestFirst.map((commit) => ({
    key: commit.sha,
    disabled: !fromIsBase && !selectableTo(commits, ends.fromSha, commit.sha),
    selected: ends.toSha === commit.sha,
    content: <CommitRow commit={commit} latest={commit === head} />,
    onPick: () => go({ fromSha: ends.fromSha, toSha: commit.sha }),
  }));
  const spanned = commitsBetween(commits, fromIsBase ? "" : ends.fromSha, ends.toSha);
  const sinceCount = since && commits.some((commit) => commit.sha === since.fromSha) ? commitsBetween(commits, since.fromSha, since.toSha).length : 0;
  const sinceOn = Boolean(since && comparison?.fromSha === since.fromSha && comparison.toSha === since.toSha);
  // The reader's own range or single commit: neither preset is pressed,「⋯」is, and the range line shows.
  const custom = Boolean(comparison) && !sinceOn;
  const toggle = () => {
    place();
    setOpen((current) => !current);
  };
  // 从 / 到 picks keep the popover open across the remount they cause.
  const keepOpen = (options: MenuOption[]) =>
    options.map((option) => ({
      ...option,
      onPick: () => {
        markPopoverReopen();
        option.onPick();
      },
    }));
  return (
    <section aria-label="版本切换" className="rv-vswitch-switch" ref={root}>
      <div className="rv-vswitch-bar">
        <div aria-label="快捷切换" className="rv-segmented rv-vswitch-quick" role="group">
          <button aria-pressed={!comparison} onClick={() => go({ fromSha: full.baseSha, toSha: full.headSha })} title={`MR 的全部改动 · ${commits.length} 个提交`} type="button">
            全部<span className="rv-vswitch-long">改动</span>
            <span className="rv-faint">{commits.length}</span>
          </button>
          {since ? (
            <button aria-pressed={sinceOn} onClick={() => go(since)} title={`你在 ${shortSha(since.fromSha)} 看过；查看之后的改动`} type="button">
              上次<span className="rv-vswitch-long">以来</span>
              {sinceCount ? <span className="rv-faint">+{sinceCount}</span> : null}
            </button>
          ) : null}
        </div>
        <button aria-expanded={open} aria-haspopup="dialog" aria-label="自定义范围 / 单个提交" aria-pressed={custom} className="rv-vswitch-more" onClick={toggle} {...tip("自定义范围 / 单个提交")} type="button">
          <Icon name="more" />
        </button>
      </div>
      {custom ? (
        <p className="rv-vswitch-range">
          {comparison?.commit ? (
            <>
              提交 <code>{commitLabel(commits, ends.toSha, full)}</code>
            </>
          ) : (
            <>
              <code>{commitLabel(commits, ends.fromSha, full)}</code> → <code>{commitLabel(commits, ends.toSha, full)}</code> · {spanned.length} 个提交
            </>
          )}{" "}
          · {/* §19.3.1 the file list below follows the comparison; until its diff is computed it is empty. */}
          {loading ? "正在计算涉及的文件…" : `${fileCount} 个文件`}
          <button aria-label="回到全部改动" className="rv-vswitch-clear" onClick={() => go({ fromSha: full.baseSha, toSha: full.headSha })} type="button">
            <Icon name="close" />
          </button>
        </p>
      ) : null}
      {open ? (
        <div aria-label="自定义范围" className="rv-vswitch-pop" role="dialog" style={at ? { left: at.left, top: at.top } : undefined}>
          <div className="rv-vswitch-pop-title">自定义范围</div>
          <div className="rv-vswitch-row">
            <VersionMenu label="从" options={keepOpen(fromOptions)} title="选择起始版本" value={commitLabel(commits, ends.fromSha, full)} />
            <Icon name="arrow" />
            <VersionMenu label={ends.toSha === full.headSha ? "到 · 最新" : "到"} options={keepOpen(toOptions)} title="选择结束版本" value={commitLabel(commits, ends.toSha, full)} />
          </div>
          <div className="rv-vswitch-pop-title">单个提交</div>
          <div aria-label="选择一个提交" className="rv-vswitch-picklist" role="listbox">
            {newestFirst.map((commit) => {
              const target = commitComparison(commit);
              return (
                <button
                  aria-selected={comparison?.commit === commit.sha}
                  className={comparison?.commit === commit.sha ? "rv-vswitch-option rv-is-selected" : "rv-vswitch-option"}
                  disabled={!target}
                  key={commit.sha}
                  onClick={() => {
                    if (target) go(target);
                    setOpen(false);
                  }}
                  role="option"
                  type="button"
                >
                  <span className="rv-vswitch-check">{comparison?.commit === commit.sha ? <Icon name="check" /> : null}</span>
                  <CommitRow commit={commit} latest={commit === head} />
                </button>
              );
            })}
          </div>
          <div className="rv-vswitch-pop-foot">
            <span>
              {commits.length} 个提交{full.commitsTruncated ? `（只列出最新 ${commits.length} 个）` : ""} · Esc 关闭
            </span>
            {comparison ? (
              <button
                onClick={() => {
                  go({ fromSha: full.baseSha, toSha: full.headSha });
                  setOpen(false);
                }}
                type="button"
              >
                回到全部改动
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function comparisonTitle(comparison: Comparison, commits: readonly ReviewViewCommit[], since: boolean): { eyebrow: string; title: JSX.Element; note: string } {
  if (since) {
    const count = commitsBetween(commits, comparison.fromSha, comparison.toSha).length;
    return {
      eyebrow: "自上次查看以来",
      title: <>你上次看过之后的改动</>,
      note: `你在 ${shortSha(comparison.fromSha)} 看过${count > 0 ? `；之后 ${count} 个提交` : ""}。在这里勾的已看会映射回完整 diff。`,
    };
  }
  const commit = comparison.commit ? commits.find((candidate) => candidate.sha === comparison.commit) : undefined;
  if (commit) {
    return {
      eyebrow: "单个提交",
      title: (
        <>
          <code>{shortSha(commit.sha)}</code> {commit.title}
        </>
      ),
      note: "只看这个提交的改动。hunk 不对应单元；在这里勾的已看会映射回完整 diff。",
    };
  }
  return {
    eyebrow: "比较提交",
    title: (
      <>
        比较 <code>{shortSha(comparison.fromSha)}</code> → <code>{shortSha(comparison.toSha)}</code>
      </>
    ),
    note: "只看这两个版本之间的改动。hunk 不对应单元；在这里勾的已看会映射回完整 diff。",
  };
}

/** §19.3.1 the page header of a comparison, in place of「全部文件变更」. */
export function ComparisonIntro({ comparison, commits, diff, mergeRequestIid, since = false }: { comparison: Comparison; commits: readonly ReviewViewCommit[]; diff: DiffSnapshot | null; mergeRequestIid: number; since?: boolean }) {
  const { eyebrow, title, note } = comparisonTitle(comparison, commits, since);
  const additions = diff?.files.reduce((sum, file) => sum + file.additions, 0) ?? 0;
  const deletions = diff?.files.reduce((sum, file) => sum + file.deletions, 0) ?? 0;
  return (
    <section className="rv-files-intro">
      <div className="rv-eyebrow">
        <Icon name="branch" />
        MR !{mergeRequestIid} · {eyebrow}
      </div>
      <div className="rv-files-title-row">
        <h1 className="rv-comparison-title">{title}</h1>
        {diff ? (
          <span className="rv-muted rv-small">
            {diff.files.length} 个文件 · <span className="rv-ok">+{additions}</span> <span className="rv-danger">−{deletions}</span>
          </span>
        ) : null}
      </div>
      <p className="rv-tier-reason">{note}</p>
    </section>
  );
}

/** §19.3.1 the strip under the header:「正在查看 …」and「返回全部改动」. */
export function ComparisonBar({ comparison, commits, diff }: { comparison: Comparison; commits: readonly ReviewViewCommit[]; diff: DiffSnapshot | null }) {
  const [searchParams] = useSearchParams();
  const spanned = commitsBetween(commits, comparison.fromSha, comparison.toSha);
  return (
    <div className="rv-comparison-bar">
      <Icon name="branch" />
      <span>
        正在查看 <strong>{comparison.commit ? "1 个提交" : `${spanned.length} 个提交`}</strong>{" "}
        <code>{shortSha(comparison.fromSha)}</code> → <code>{shortSha(comparison.toSha)}</code>
        {diff ? ` · ${diff.files.length} 个文件` : ""}
      </span>
      <Link className="rv-banner-action" to={comparisonSearch(searchParams, null)}>
        返回全部改动
      </Link>
    </div>
  );
}

export function ComparisonPending() {
  return (
    <section aria-busy="true" aria-live="polite" className="rv-comparison-pending">
      <span aria-hidden="true" className="rv-loading-ring" />
      正在计算这个对比的改动…
      <div className="rv-skeleton-line" />
      <div className="rv-skeleton-line rv-short" />
    </section>
  );
}

export function ComparisonFailed({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <section className="rv-comparison-pending" role="alert">
      <Icon name="warning" />
      {error}
      <button className="rv-btn rv-ghost" onClick={onRetry} type="button">
        重试
      </button>
    </section>
  );
}

const CARRY_DISMISSED_PREFIX = "review-view:carry-dismissed:";

/** §19.5.1 the one-time notice of 已看 carried from an earlier version; dismissed per view, in this browser. */
export function CarryNotice({ carry, viewId }: { carry: ReviewViewViewerCarry; viewId: string }) {
  const key = `${CARRY_DISMISSED_PREFIX}${viewId}`;
  const [dismissed, setDismissed] = useState(() => {
    try {
      return window.localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  });
  if (dismissed || (carry.carried === 0 && carry.changedSinceSeen.length === 0)) return null;
  return (
    <section aria-live="polite" className="rv-carry-notice">
      <Icon name="check" />
      <span>
        已沿用你在上一版（<code>{shortSha(carry.fromHeadSha)}</code>）的 <strong>{carry.carried} 处已看</strong>
        {carry.changedSinceSeen.length > 0 ? (
          <>
            ，<span className="rv-warn">{carry.changedSinceSeen.length} 处看过后有改动</span>
          </>
        ) : null}
      </span>
      <button
        aria-label="关闭提示"
        className="rv-icon-btn"
        onClick={() => {
          setDismissed(true);
          try {
            window.localStorage.setItem(key, "1");
          } catch {
            // Private mode: the notice comes back next time.
          }
        }}
        type="button"
      >
        <Icon name="close" />
      </button>
    </section>
  );
}
