import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type {
  EvidenceVerification,
  GraphEvidence,
  IntentConflict,
  ReviewViewFindingDiscussion,
  RunEvidence,
  RunTestStatus,
  VerifiedEvidence,
} from "@ci-agent/shared";

import { Icon } from "./icons.tsx";
import { conflictMaxHeight, placeConflictDialog } from "./conflict-position.ts";
import {
  blobUrl,
  evidenceSourceUrl,
  formatRunDuration,
  formatVideoTime,
  RUN_STATUS_NAMES,
  runScreenshotUrl,
  runVideoUrl,
} from "./model.ts";

/** §18.4.7: status word in its colour; `badge` adds the bordered box of the card heading. */
export function RunStatus({ status, badge = false }: { status: RunTestStatus; badge?: boolean }) {
  return <span className={`rv-run-status rv-${status}${badge ? " rv-run-badge" : ""}`}>{RUN_STATUS_NAMES[status]}</span>;
}

/** A screenshot that may have been cleaned up by retention since the view was made. */
function RunShot({ src, alt, className, width, height, cleaned }: { src: string; alt: string; className: string; width: number; height: number; cleaned: ReactNode }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <>{cleaned}</>;
  return <img alt={alt} className={className} height={height} loading="lazy" onError={() => setFailed(true)} src={src} width={width} />;
}

/**
 * A native <dialog> driven by React state: `showModal()` while `open`, and a
 * close from Esc or a backdrop click reports back through `onClose`. Call it
 * before any layout effect that measures the dialog: layout effects run in
 * declaration order, so the dialog is open by the time that one runs.
 */
export function useModalDialog(open: boolean, onClose: () => void): RefObject<HTMLDialogElement> {
  const ref = useRef<HTMLDialogElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // A layout effect, so the dialog is already open (in the top layer, with a
  // real size) when a caller's own layout effect measures and places it.
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const handleClose = () => onCloseRef.current();
    const handleClick = (event: MouseEvent) => {
      if (event.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      const outside = event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
      if (outside) dialog.close();
    };
    dialog.addEventListener("close", handleClose);
    dialog.addEventListener("click", handleClick);
    return () => {
      dialog.removeEventListener("close", handleClose);
      dialog.removeEventListener("click", handleClick);
    };
  }, []);

  return ref;
}

export function EvidenceChip({ evidence, onOpen }: { evidence: VerifiedEvidence | undefined; onOpen: (id: string) => void }) {
  if (!evidence) return null;
  const unverified = evidence.verification === "unverified";
  return (
    <button
      aria-label={`查看证据 ${evidence.label}`}
      className={unverified ? "rv-evidence-chip rv-unverified" : "rv-evidence-chip"}
      data-evidence-id={evidence.id}
      onClick={() => onOpen(evidence.id)}
      type="button"
    >
      {evidence.kind === "run" && runScreenshotUrl(evidence) ? (
        <RunShot
          alt={`${evidence.label} 截图`}
          className="rv-run-chip-shot"
          cleaned={<Icon name="run" />}
          height={14}
          src={runScreenshotUrl(evidence)!}
          width={20}
        />
      ) : (
        <Icon name={evidence.kind} />
      )}
      {evidence.label}
      {evidence.kind === "run" && evidence.run?.test ? <RunStatus status={evidence.run.test.status} /> : null}
      {unverified ? " · 未核实" : null}
    </button>
  );
}

function verificationLine(evidence: VerifiedEvidence): ReactNode {
  if (evidence.verification === "verified") {
    return (
      <p className="rv-muted">
        <Icon name="check" /> 服务端已核实
      </p>
    );
  }
  if (evidence.verification === "unverified") {
    return (
      <p className="rv-warn">
        <Icon name="warning" /> 未核实
      </p>
    );
  }
  return (
    <p className="rv-muted">
      <Icon name="gap" /> 缺失证据 · 无需核实
    </p>
  );
}

function locationOf(evidence: VerifiedEvidence): string | null {
  switch (evidence.kind) {
    case "source":
      return `${evidence.path}:${evidence.startLine}${evidence.endLine && evidence.endLine !== evidence.startLine ? `–${evidence.endLine}` : ""}`;
    case "doc":
      return evidence.at ? `${evidence.path}:${evidence.at.line}` : evidence.path;
    case "history":
      return evidence.commitSha;
    case "ticket":
      return `#${evidence.issueIid}`;
    case "gap":
      return evidence.at ? `${evidence.at.path}:${evidence.at.line}` : null;
    default:
      return null;
  }
}

function quoteOf(evidence: VerifiedEvidence): string | undefined {
  return evidence.kind === "doc" || evidence.kind === "ticket" || evidence.kind === "history" ? evidence.quote : undefined;
}

function GraphCallers({ evidence, projectUrl, headSha }: { evidence: GraphEvidence & EvidenceVerification; projectUrl: string; headSha: string }) {
  return (
    <>
      <p className="rv-small rv-muted" style={{ marginTop: 15 }}>
        调用符号 <code>{evidence.symbol}</code> · {evidence.callers.length} 个调用方
      </p>
      <ul>
        {evidence.callers.map((caller) => (
          <li key={`${caller.path}:${caller.line}`}>
            <a href={blobUrl(projectUrl, headSha, caller.path, caller.line)} rel="noopener noreferrer" target="_blank">
              <code>
                {caller.path}:{caller.line}
              </code>{" "}
              <Icon name="external" />
            </a>
          </li>
        ))}
      </ul>
    </>
  );
}

/** §18.4.7 run card: case and status, job / pipeline / duration, failure output, screenshot and recording. */
function RunDetails({ evidence }: { evidence: RunEvidence & EvidenceVerification }) {
  const test = evidence.test;
  const detail = evidence.run?.test;
  const browser = evidence.run?.browser;
  const shot = runScreenshotUrl(evidence);
  const video = runVideoUrl(evidence);
  const status = detail?.status ?? test?.status;
  const classname = detail?.classname ?? test?.classname;
  return (
    <>
      {test ? (
        <div className="rv-run-heading">
          {status ? <RunStatus badge status={status} /> : null}
          <div className="rv-run-case">
            {classname ? <code translate="no">{classname} ›</code> : null} <span>{test.name}</span>
          </div>
        </div>
      ) : null}
      {test ? (
        <div className="rv-run-meta">
          {detail?.jobWebUrl ? (
            <a href={detail.jobWebUrl} rel="noopener noreferrer" target="_blank">
              {detail.jobName} <Icon name="external" />
            </a>
          ) : (
            <span>{detail?.jobName ?? `作业 #${test.jobId}`}</span>
          )}
          <span aria-hidden="true">·</span>
          {detail?.pipelineWebUrl ? (
            <a href={detail.pipelineWebUrl} rel="noopener noreferrer" target="_blank">
              流水线 #{test.pipelineId} <Icon name="external" />
            </a>
          ) : (
            <span>流水线 #{test.pipelineId}</span>
          )}
          {detail?.durationMs !== undefined ? (
            <>
              <span aria-hidden="true">·</span>
              <span>耗时 {formatRunDuration(detail.durationMs)}</span>
            </>
          ) : null}
        </div>
      ) : null}
      {verificationLine(evidence)}
      {detail?.failureMessage ? <pre className="rv-run-failure">{detail.failureMessage}</pre> : null}
      {evidence.browser && browser ? (
        <>
          <figure className="rv-run-media">
            {shot ? (
              <RunShot
                alt={`${evidence.label}：${browser.action ?? "浏览器操作"}${browser.url ? ` · ${browser.url}` : ""}`}
                className="rv-run-shot"
                cleaned={<RunCleaned />}
                height={600}
                src={shot}
                width={960}
              />
            ) : (
              <RunCleaned />
            )}
            <figcaption>测试环境浏览器截图 · 任务 {evidence.browser.taskId.slice(0, 8)}</figcaption>
          </figure>
          <div className="rv-run-media-links">
            {shot ? (
              <a href={shot} rel="noopener noreferrer" target="_blank">
                看原图 <Icon name="external" />
              </a>
            ) : null}
            {video ? (
              <a href={video} rel="noopener noreferrer" target="_blank">
                {browser.videoTimeMs ? `看录像（从 ${formatVideoTime(browser.videoTimeMs)} 开始）` : "看录像"} <Icon name="external" />
              </a>
            ) : null}
          </div>
          {browser.action || browser.url ? (
            <p className="rv-run-operation">
              {browser.action ? <code>{browser.action}</code> : null}
              {browser.action && browser.url ? " · " : null}
              {browser.url ? <code translate="no">{browser.url}</code> : null}
            </p>
          ) : null}
        </>
      ) : null}
    </>
  );
}

function RunCleaned() {
  return (
    <div className="rv-run-cleaned">
      <Icon name="gap" />
      <strong>截图已清理</strong>
      <small>浏览器产物已按保留策略清理，生成时的核实结论不变。</small>
    </div>
  );
}

function EvidenceDetails({
  evidence,
  projectUrl,
  headSha,
  validationNote,
}: {
  evidence: VerifiedEvidence;
  projectUrl: string;
  headSha: string;
  validationNote: string | undefined;
}) {
  const location = locationOf(evidence);
  const quote = quoteOf(evidence);
  if (evidence.kind === "run") {
    return (
      <>
        <RunDetails evidence={evidence} />
        {evidence.verification === "unverified" ? (
          <div className="rv-decision-hint" style={{ borderStyle: "dashed" }}>
            <strong>未核实原因</strong>
            <p>{evidence.verificationNote ?? validationNote ?? "服务端未提供核实说明。"}</p>
          </div>
        ) : null}
      </>
    );
  }
  return (
    <>
      {verificationLine(evidence)}
      {location ? (
        <div className="rv-path-block">
          <code>{location}</code>
        </div>
      ) : null}
      {quote ? <blockquote>{quote}</blockquote> : null}
      {evidence.kind === "gap" ? <p style={{ marginTop: 15 }}>{evidence.description}</p> : null}
      {evidence.kind === "finding" ? <p style={{ marginTop: 15 }}>Review 发现 #{evidence.findingIndex + 1}</p> : null}
      {evidence.kind === "graph" ? <GraphCallers evidence={evidence} headSha={headSha} projectUrl={projectUrl} /> : null}
      {evidence.verification === "unverified" ? (
        <div className="rv-decision-hint" style={{ borderStyle: "dashed" }}>
          <strong>未核实原因</strong>
          <p>{evidence.verificationNote ?? validationNote ?? "服务端未提供核实说明。"}</p>
        </div>
      ) : null}
      {!evidence.anchor ? <p className="rv-small rv-faint" style={{ marginTop: 15 }}>此证据没有行级锚点，只在单元层面展示。</p> : null}
    </>
  );
}

export function EvidenceDialog({
  evidence,
  onClose,
  projectUrl,
  headSha,
  discussions,
  validationNote,
}: {
  evidence: VerifiedEvidence | null;
  onClose: () => void;
  projectUrl: string;
  headSha: string;
  discussions: ReviewViewFindingDiscussion[] | undefined;
  /** Fallback reason from the validation report when the evidence carries none. */
  validationNote: string | undefined;
}) {
  const ref = useModalDialog(evidence !== null, onClose);
  const url = evidence ? evidenceSourceUrl(evidence, projectUrl, headSha, discussions) : null;
  return (
    <dialog aria-labelledby="rv-evidence-title" className="rv-evidence-dialog" ref={ref}>
      {evidence ? (
        <>
          <div className="rv-dialog-head">
            <h2 id="rv-evidence-title">
              <Icon name={evidence.kind} /> {evidence.label}
            </h2>
            <button aria-label="关闭证据详情" className="rv-icon-btn" onClick={() => ref.current?.close()} type="button">
              <Icon name="close" />
            </button>
          </div>
          <div className="rv-dialog-body rv-evidence-body">
            <EvidenceDetails evidence={evidence} headSha={headSha} projectUrl={projectUrl} validationNote={validationNote} />
            {url ? (
              <div className="rv-dialog-foot">
                <a className="rv-btn" href={url} rel="noopener noreferrer" target="_blank">
                  打开来源 <Icon name="external" />
                </a>
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </dialog>
  );
}

/** Last path segment, so a side reads 「model-serving-form.md:95」. */
function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1) || path;
}

/**
 * Where one side of a conflict comes from — the file and line, the issue, the
 * commit — shown as that side's card heading and linking there. Two doc sides
 * of one file still read differently and each opens its own line. `head` may
 * be ellipsized in a narrow card; `tail` (the line number) always stays
 * visible, since it is what tells two sides of one file apart. `label` is the
 * link's accessible name.
 */
export function conflictSideTarget(evidence: VerifiedEvidence): { label: string; head: string; tail: string; title: string } {
  const target = (head: string, tail: string, title: string) => ({ label: `打开 ${head}${tail}`, head, tail, title });
  switch (evidence.kind) {
    case "doc": {
      const at = evidence.at ? `:${evidence.at.line}` : "";
      return target(baseName(evidence.path), at, `${evidence.path}${at}`);
    }
    case "source":
      return target(baseName(evidence.path), `:${evidence.startLine}`, `${evidence.path}:${evidence.startLine}`);
    case "ticket":
      return target("工单 ", `#${evidence.issueIid}`, `#${evidence.issueIid}`);
    case "history":
      return target("提交 ", evidence.commitSha.slice(0, 7), evidence.commitSha);
    case "finding":
      return target("Review 发现 ", `#${evidence.findingIndex + 1}`, `Review 发现 #${evidence.findingIndex + 1}`);
    default:
      return target(evidence.label, "", evidence.label);
  }
}

function squash(text: string): string {
  return text.toLowerCase().replace(/[\s·:#：]/g, "");
}

/**
 * The agent's own label for a side, shown as a small tag under the location
 * heading — unless it only restates that location (「#212」, 「7d1e0b4」).
 */
export function conflictSideTag(sideLabel: string, evidence: VerifiedEvidence | undefined): string | null {
  const label = squash(sideLabel);
  if (!label) return null;
  if (!evidence) return sideLabel;
  const { head, tail, title } = conflictSideTarget(evidence);
  return squash(`${head}${tail}${title}`).includes(label) ? null : sideLabel;
}

/** The chip that opened the popover, or the same conflict's chip after a re-render replaced it. */
function conflictAnchor(trigger: HTMLElement | null, conflictId: string): HTMLElement | null {
  const element = trigger?.isConnected ? trigger : document.querySelector<HTMLElement>(`[data-conflict-id="${CSS.escape(conflictId)}"]`);
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  // A chip in a collapsed file or hidden pane has no box to point at.
  return rect.width === 0 && rect.height === 0 ? null : element;
}

export function ConflictDialog({
  conflict,
  trigger,
  onClose,
  evidenceById,
  projectUrl,
  headSha,
  scrollContainer,
  headerRef,
}: {
  conflict: IntentConflict | null;
  trigger: HTMLElement | null;
  onClose: () => void;
  evidenceById: Map<string, VerifiedEvidence>;
  projectUrl: string;
  headSha: string;
  scrollContainer: RefObject<HTMLElement>;
  headerRef: RefObject<HTMLElement>;
}) {
  // Declared before the placement effect below: its layout effect opens the
  // dialog first, so placement measures an open dialog.
  const ref = useModalDialog(conflict !== null, onClose);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const pointerRef = useRef<HTMLSpanElement>(null);

  // Pin the popover beside its diff annotation, inside the viewport, and keep
  // it there while the diff scrolls underneath.
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!conflict || !dialog) return;
    titleRef.current?.focus({ preventScroll: true });
    const position = () => {
      if (!dialog.open) return;
      const element = conflictAnchor(trigger, conflict.conflictId);
      const visual = window.visualViewport;
      const viewportTop = visual?.offsetTop ?? 0;
      const viewport = {
        width: window.innerWidth,
        top: viewportTop,
        bottom: viewportTop + (visual?.height ?? window.innerHeight),
        headerBottom: headerRef.current?.getBoundingClientRect().bottom ?? 0,
      };
      dialog.style.maxHeight = `${conflictMaxHeight(viewport)}px`;
      const box = dialog.getBoundingClientRect();
      const anchor = element ? { chip: element.getBoundingClientRect(), row: (element.closest("tr") ?? element).getBoundingClientRect() } : null;
      const place = placeConflictDialog(box, viewport, anchor);
      dialog.style.left = `${place.left}px`;
      dialog.style.right = "auto";
      dialog.style.top = `${place.top}px`;
      const pointer = pointerRef.current;
      if (pointer) {
        pointer.hidden = place.pointerTop === null;
        pointer.dataset.side = place.side ?? "";
        if (place.pointerTop !== null) pointer.style.top = `${place.pointerTop}px`;
      }
    };
    const main = scrollContainer.current;
    const element = conflictAnchor(trigger, conflict.conflictId);
    const rect = element?.getBoundingClientRect();
    if (main && rect && rect.bottom > window.innerHeight - 24) {
      main.scrollTop += rect.bottom - window.innerHeight + 24;
    }
    position();
    // The popover's own height decides how far it may sit down the page.
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
    resize?.observe(dialog);
    main?.addEventListener("scroll", position, { passive: true });
    window.addEventListener("resize", position);
    window.visualViewport?.addEventListener("resize", position);
    window.visualViewport?.addEventListener("scroll", position);
    return () => {
      resize?.disconnect();
      main?.removeEventListener("scroll", position);
      window.removeEventListener("resize", position);
      window.visualViewport?.removeEventListener("resize", position);
      window.visualViewport?.removeEventListener("scroll", position);
    };
  }, [conflict, trigger, ref, scrollContainer, headerRef]);

  return (
    <dialog aria-labelledby="rv-conflict-title" className="rv-conflict-dialog" ref={ref}>
      {conflict ? (
        <>
          <span aria-hidden="true" className="rv-conflict-pointer" ref={pointerRef} />
          <div className="rv-dialog-head">
            <div>
              <div className="rv-conflict-eyebrow">
                <Icon name="conflict" />
                两条已核实证据
              </div>
              <h2 id="rv-conflict-title" ref={titleRef} tabIndex={-1}>
                {conflict.title}
              </h2>
            </div>
            <button aria-label="关闭冲突弹层" className="rv-icon-btn" onClick={() => ref.current?.close()} type="button">
              <Icon name="close" />
            </button>
          </div>
          <div className="rv-dialog-body">
            <code className="rv-small rv-faint">
              {conflict.anchor.path}:{conflict.anchor.line}
            </code>
            <div className="rv-conflict-sides">
              {conflict.sides.map((side, index) => {
                const evidence = evidenceById.get(side.evidenceId);
                return [
                  index === 1 ? (
                    <div className="rv-versus" key="versus">
                      vs
                    </div>
                  ) : null,
                  <div className={conflict.current === index ? "rv-conflict-side rv-current" : "rv-conflict-side"} key={side.evidenceId + index}>
                    <ConflictSideHeading evidence={evidence} fallback={side.label} headSha={headSha} projectUrl={projectUrl} />
                    {evidence && conflictSideTag(side.label, evidence) ? <div className="rv-side-tag">{side.label}</div> : null}
                    <p className="rv-side-statement">{side.statement}</p>
                    {conflict.current === index ? (
                      <div className="rv-current-label">
                        <Icon name="check" />
                        当前代码遵循
                      </div>
                    ) : null}
                  </div>,
                ];
              })}
            </div>
            {conflict.current === null ? <p className="rv-small rv-warn">看不出当前代码遵循哪一方。</p> : null}
            <p className="rv-conflict-note">{conflict.note}</p>
            <div className="rv-decision-hint">
              <strong>决定之前</strong>
              <p>先确认两方意图哪一项优先，再批准本次变更。测试无法代替这个决定。</p>
            </div>
          </div>
        </>
      ) : null}
    </dialog>
  );
}

/** A side's card heading: where its evidence lives, linking there when it has a page. */
function ConflictSideHeading({
  evidence,
  fallback,
  projectUrl,
  headSha,
}: {
  evidence: VerifiedEvidence | undefined;
  fallback: string;
  projectUrl: string;
  headSha: string;
}) {
  if (!evidence) {
    return (
      <div className="rv-side-label">
        <Icon name="info" />
        <span className="rv-side-link-head">{fallback}</span>
      </div>
    );
  }
  const url = evidenceSourceUrl(evidence, projectUrl, headSha, undefined);
  const { label, head, tail, title } = conflictSideTarget(evidence);
  const text = (
    <>
      <span className="rv-side-link-head">{head}</span>
      {tail ? <span className="rv-side-link-tail">{tail}</span> : null}
    </>
  );
  return (
    <div className="rv-side-label">
      <Icon name={evidence.kind} />
      {url ? (
        <a aria-label={label} className="rv-side-link" href={url} rel="noopener noreferrer" target="_blank" title={title}>
          {text}
          <Icon name="external" />
        </a>
      ) : (
        <span className="rv-side-link" title={title}>
          {text}
        </span>
      )}
    </div>
  );
}
