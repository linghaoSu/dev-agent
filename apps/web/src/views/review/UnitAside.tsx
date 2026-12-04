/**
 * §18.14 (docs/design/review-view-design.md): the unit page's right sidebar —
 * the agent's self-assessment with its evidence, the narrative at the current
 * depth and the key lines, kept in view while the diff is read. Collapsed, it
 * is a strip on top of the diff's annotation column; below 1200 px, a summary
 * bar over the diff that opens into a panel.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Link } from "react-router-dom";
import type { KeyLine, NormalizedUnit, VerifiedEvidence } from "@ci-agent/shared";

import { Icon } from "./icons.tsx";
import { currentKeyLine, keyLineLocation } from "./keylines.ts";
import { escapeOwnedElsewhere, stickyTop } from "./layout.ts";
import { DEPTHS, assessmentOf, type Depth } from "./model.ts";
import { AssessmentTag } from "./ReadabilityViews.tsx";
import { circledNumber } from "./readability.ts";
import { tip } from "./Tooltip.tsx";
import { RichText, SelfAssessmentBody, unitSearch, type EvidenceProps } from "./UnitPanel.tsx";

export type AsideState = "open" | "collapsed" | "closed";

/** Run evidence whose test failed or errored, among the self-assessment's. */
export function failedRuns(unit: NormalizedUnit, evidenceById: ReadonlyMap<string, VerifiedEvidence>): number {
  return (unit.selfAssessment?.evidenceIds ?? []).filter((id) => {
    const status = evidenceById.get(id)?.run?.test?.status;
    return status === "failed" || status === "error";
  }).length;
}

/** The self-assessment tag's words for tooltips: 「确定有问题」… */
const ASSESS_WORDS = { defect: "确定有问题", concern: "觉得有问题", clean: "没发现问题", unassessed: "未自评", generated: "生成" } as const;
// §18.12.5: clean stays neutral — no green, no tick.
const ASSESS_ICONS = { defect: "error", concern: "warning", clean: "agent", unassessed: "info", generated: "lock" } as const;

export interface UnitAsideProps extends EvidenceProps {
  unit: NormalizedUnit;
  /** Reading-order position and count, for「单元 3 / 12」. */
  position: number;
  total: number;
  depth: Depth;
  /** The key line being read (1-based), and the one under the pointer in the diff. */
  current: number | null;
  hovered: number | null;
  onJump: (path: string, line: number, number: number) => void;
}

/** The sidebar's sections, shared by the column and the narrow panel. */
function AsideSections({ unit, depth, current, hovered, onJump, evidenceById, onOpenEvidence }: Omit<UnitAsideProps, "position" | "total">) {
  const evidence = { evidenceById, onOpenEvidence };
  const count = unit.selfAssessment?.evidenceIds.length ?? 0;
  const failed = failedRuns(unit, evidenceById);
  const listRef = useRef<HTMLOListElement>(null);
  // Keep the current key line visible inside the sidebar's own scroll.
  useEffect(() => {
    if (current === null) return;
    const item = listRef.current?.querySelector<HTMLElement>(`[data-keyline="${current}"]`);
    if (item && typeof item.scrollIntoView === "function") item.scrollIntoView({ block: "nearest" });
  }, [current]);
  return (
    <>
      <details className="rv-aside-section rv-aside-assess" open>
        <summary>
          <Icon className="rv-chevron" name="chevron" />
          <strong>agent 自评</strong>
          <AssessmentTag unit={unit} />
          {count ? (
            <span className="rv-aside-count">
              {count} 条证据{failed ? <span className="rv-danger"> · {failed} 失败</span> : null}
            </span>
          ) : null}
        </summary>
        <div className="rv-aside-assess-body">
          <SelfAssessmentBody unit={unit} {...evidence} />
        </div>
      </details>
      <section aria-label="说明" className="rv-aside-section">
        <h2 className="rv-aside-heading">说明</h2>
        <nav aria-label="侧栏叙述详略" className="rv-segmented rv-aside-depth">
          {DEPTHS.map((entry) => (
            <Link aria-current={entry.id === depth ? "page" : undefined} key={entry.id} replace to={unitSearch(unit.unitId, entry.id)}>
              {entry.label}
            </Link>
          ))}
        </nav>
        <p className="rv-aside-narrative">
          <RichText evidenceById={evidenceById} onOpenEvidence={onOpenEvidence} parts={unit.narrative[depth]} />
        </p>
      </section>
      <section aria-label="本单元要看的行" className="rv-aside-section">
        <h2 className="rv-aside-heading">
          本单元要看的行 <span className="rv-faint">· {unit.keyLines.length} 处</span>
        </h2>
        {unit.keyLines.length === 0 ? (
          <p className="rv-small rv-faint">本单元没有标出要看的行</p>
        ) : (
          <ol className="rv-aside-keylines" ref={listRef}>
            {unit.keyLines.map((keyLine, index) => {
              const number = index + 1;
              const classes = ["rv-aside-keyline", number === current ? "rv-current" : "", number === hovered ? "rv-hovered" : ""].filter(Boolean).join(" ");
              return (
                <li data-keyline={number} key={`${index}:${keyLine.path}:${keyLine.line}`}>
                  <button
                    aria-current={number === current ? "location" : undefined}
                    aria-label={`本单元要看的行 ${circledNumber(number)}：${keyLine.path} 第 ${keyLine.line} 行，${keyLine.note}`}
                    className={classes}
                    onClick={() => onJump(keyLine.path, keyLine.line, number)}
                    type="button"
                  >
                    <span aria-hidden="true" className="rv-keyline-number">
                      {circledNumber(number)}
                    </span>
                    <span className="rv-aside-keyline-text">
                      <span className="rv-aside-keyline-where" {...tip(`${keyLine.path}:${keyLine.line}`)}>
                        {keyLineLocation(keyLine.path, keyLine.line)}
                      </span>
                      <span className="rv-aside-keyline-note">{keyLine.note}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </>
  );
}

/** §18.14.1: the sidebar column, sticky beside the unit page. */
export function UnitAside({ position, total, onCollapse, onClose, ...props }: UnitAsideProps & { onCollapse: () => void; onClose: () => void }) {
  return (
    <aside aria-label="单元侧栏" className="rv-unit-aside">
      <div className="rv-aside-head">
        <strong>本单元</strong>
        <span className="rv-faint rv-small">
          单元 {position} / {total}
        </span>
        <button aria-expanded="true" aria-label="收起单元侧栏" className="rv-icon-btn" onClick={onCollapse} {...tip("收起单元侧栏 · ]")} type="button">
          <Icon name="double-chevron" />
        </button>
        <button aria-label="关闭单元侧栏" className="rv-icon-btn" onClick={onClose} {...tip("关闭单元侧栏")} type="button">
          <Icon name="close" />
        </button>
      </div>
      <div className="rv-aside-scroll">
        <AsideSections {...props} />
      </div>
    </aside>
  );
}

/** The figures the collapsed strip and the summary bar show. */
function useAsideFigures(unit: NormalizedUnit, evidenceById: ReadonlyMap<string, VerifiedEvidence>) {
  const key = assessmentOf(unit);
  return { key, words: ASSESS_WORDS[key], failed: failedRuns(unit, evidenceById), evidence: unit.selfAssessment?.evidenceIds.length ?? 0, lines: unit.keyLines.length };
}

/**
 * §18.14.4: the collapsed sidebar — a strip at the right end of the stuck
 * file header, above the diff's annotation column: «, the assessment, failed
 * runs, key lines and the one being read. Any of it opens the sidebar again.
 */
export function UnitAsideStrip({
  unit,
  evidenceById,
  current,
  onExpand,
}: {
  unit: NormalizedUnit;
  evidenceById: ReadonlyMap<string, VerifiedEvidence>;
  current: number | null;
  onExpand: () => void;
}) {
  const figures = useAsideFigures(unit, evidenceById);
  return (
    <div aria-label="单元侧栏（已收起）" className="rv-aside-strip" role="group">
        <button aria-expanded="false" aria-label="展开单元侧栏" className="rv-strip-btn" onClick={onExpand} {...tip("展开单元侧栏 · ]")} type="button">
          <Icon className="rv-flip" name="double-chevron" />
        </button>
        <button
          aria-label={`agent 自评：${figures.words}`}
          className={`rv-strip-btn rv-assess-${figures.key}`}
          onClick={onExpand}
          {...tip(`agent 自评：${figures.words}`)}
          type="button"
        >
          <Icon name={ASSESS_ICONS[figures.key]} />
        </button>
        {figures.failed ? (
          <button aria-label={`${figures.failed} 条 run 证据失败`} className="rv-strip-btn rv-danger" onClick={onExpand} {...tip(`${figures.failed} 条 run 证据失败`)} type="button">
            <Icon name="run" />
            {figures.failed}
          </button>
        ) : null}
        <button aria-label={`${figures.lines} 处要看的行`} className="rv-strip-btn" onClick={onExpand} {...tip(`${figures.lines} 处要看的行`)} type="button">
          <Icon name="list" />
          {figures.lines}
        </button>
        {current !== null ? (
          <button aria-label={`正在读第 ${current} 处`} className="rv-strip-btn rv-strip-current" onClick={onExpand} {...tip(`正在读 ${circledNumber(current)}`)} type="button">
            {circledNumber(current)}
          </button>
        ) : null}
    </div>
  );
}

/**
 * §18.14.5: below 1200 px — a bar under the diff toolbar summing the unit up,
 * opening into a panel over the diff with the sidebar's sections. Esc, a press
 * outside, the bar again or a jump close it.
 */
export function UnitBrief(props: UnitAsideProps & { compact: boolean }) {
  const { unit, evidenceById, compact, onJump } = props;
  const figures = useAsideFigures(unit, evidenceById);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => setOpen(false), [unit.unitId]);
  useEffect(() => {
    if (!open) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || escapeOwnedElsewhere()) return;
      event.preventDefault();
      setOpen(false);
    };
    const pointerdown = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target) && !(event.target instanceof Element && event.target.closest("dialog"))) setOpen(false);
    };
    // Capture: before the page's own Esc (full-screen, floating sidebar) sees it.
    document.addEventListener("keydown", keydown, true);
    document.addEventListener("pointerdown", pointerdown);
    return () => {
      document.removeEventListener("keydown", keydown, true);
      document.removeEventListener("pointerdown", pointerdown);
    };
  }, [open]);
  const parts: ReactNode[] = [
    <span className={`rv-brief-assess rv-assess-${figures.key}`} key="assess">
      {figures.words}
    </span>,
  ];
  if (figures.evidence && !compact) parts.push(<span key="evidence">{figures.evidence} 条证据</span>);
  if (figures.failed) parts.push(<span className="rv-danger" key="failed">{figures.failed} 失败</span>);
  parts.push(<span key="lines">{compact ? `${figures.lines} 处` : `${figures.lines} 处要看的行`}</span>);
  return (
    <div className="rv-unit-brief" ref={rootRef}>
      <button aria-expanded={open} className="rv-brief-bar" onClick={() => setOpen((value) => !value)} type="button">
        {parts.map((part, index) => (
          <span key={index}>
            {index > 0 ? <span className="rv-faint"> · </span> : null}
            {part}
          </span>
        ))}
        <Icon className="rv-chevron" name="chevron" />
      </button>
      {open ? (
        <div aria-label="单元要点" className="rv-brief-panel" role="region">
          <div className="rv-aside-head">
            <strong>本单元</strong>
            <span className="rv-faint rv-small">
              单元 {props.position} / {props.total}
            </span>
            <button aria-label="收起单元要点" className="rv-icon-btn" onClick={() => setOpen(false)} type="button">
              <Icon name="close" />
            </button>
          </div>
          <AsideSections
            {...props}
            onJump={(path, line, number) => {
              setOpen(false);
              onJump(path, line, number);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

/** §18.14.4: the closed sidebar's way back — a handle on the window's right edge. */
export function AsideHandle({ onOpen }: { onOpen: () => void }) {
  return (
    <button aria-label="打开单元侧栏" className="rv-aside-handle" onClick={onOpen} {...tip("打开单元侧栏 · ]")} type="button">
      <Icon className="rv-flip" name="chevron" />
    </button>
  );
}

/**
 * §18.14.1: which key line is being read (the scroll root's reading line, a
 * third of the way down below the sticky headers) and which one the pointer is
 * on in the diff. A click sets `current` at once; the next scroll recomputes it.
 */
export function useKeyLineReading(mainRef: RefObject<HTMLElement>, keyLines: readonly KeyLine[] | null) {
  const [current, setCurrent] = useState<number | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  // A clicked key line stays current through the jump's own scrolling, until the reader scrolls.
  const pinned = useRef<number | null>(null);
  useEffect(() => {
    const main = mainRef.current;
    pinned.current = null;
    setCurrent(null);
    setHovered(null);
    if (!main || !keyLines?.length) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      if (pinned.current !== null) return;
      const box = main.getBoundingClientRect();
      const offset = stickyTop(main);
      // At the end of the page the last key lines can never reach the line a third of the way down.
      const atEnd = main.scrollTop + main.clientHeight >= main.scrollHeight - 2;
      const reading = atEnd ? box.bottom : box.top + offset + (main.clientHeight - offset) / 3;
      const tops = keyLines.map((keyLine) => {
        const cell = main.querySelector(`[data-path="${CSS.escape(keyLine.path)}"][data-line="${keyLine.line}"]`);
        return cell ? cell.getBoundingClientRect().top : null;
      });
      setCurrent(currentKeyLine(tops, reading));
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(measure);
    };
    const unpin = () => {
      if (pinned.current === null) return;
      pinned.current = null;
      schedule();
    };
    const over = (event: PointerEvent) => {
      const row = event.target instanceof Element ? event.target.closest<HTMLElement>("tr[data-keylines]") : null;
      const number = row ? Number(row.dataset.keylines!.split(" ")[0]) : null;
      setHovered((previous) => (previous === number ? previous : number));
    };
    main.addEventListener("scroll", schedule, { passive: true });
    for (const type of ["wheel", "touchmove"] as const) main.addEventListener(type, unpin, { passive: true });
    // Keyboard scrolling reaches the focused element, often outside the scroll root.
    document.addEventListener("keydown", unpin);
    main.addEventListener("pointerover", over);
    window.addEventListener("resize", schedule);
    // Lines render late (lazy loading, unfolding): measure once more after they settle.
    const timer = window.setTimeout(schedule, 400);
    schedule();
    return () => {
      main.removeEventListener("scroll", schedule);
      for (const type of ["wheel", "touchmove"] as const) main.removeEventListener(type, unpin);
      document.removeEventListener("keydown", unpin);
      main.removeEventListener("pointerover", over);
      window.removeEventListener("resize", schedule);
      window.clearTimeout(timer);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [mainRef, keyLines]);
  const choose = useCallback((number: number) => {
    pinned.current = number;
    setCurrent(number);
  }, []);
  return { current, hovered, setCurrent: choose };
}
