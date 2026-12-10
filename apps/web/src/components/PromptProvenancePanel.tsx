import { AlertTriangle, CheckCircle2, ChevronDown, FileText, HelpCircle, X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { EmptyPanel } from "./EmptyPanel.tsx";
import { LoadingPanel } from "./LoadingPanel.tsx";
import { formatTime } from "./shared.ts";
import { PROMPT_BLOCKS, PROMPT_LAYER_LABELS } from "@ci-agent/shared";
import { ApiError, fetchPromptBlock, fetchPromptSegments, type PromptSegmentsView } from "../api.ts";
import { PromptSegmentsView as PromptSegmentsText } from "./PromptSegmentsView.tsx";
import { PromptLayerLegend } from "./SlotPromptRules.tsx";
import type {
  FeSkillsProbe,
  PromptBlockContent,
  PromptComposition,
  ReviewExtractionFunnel,
  ReviewParseFailure,
  Task,
} from "../api.ts";

/**
 * Chinese label of a prompt block id, from the shared layer table
 * (packages/shared/src/prompt-layers.ts). Unknown ids fall back to the raw id
 * so a block from a newer server still renders instead of disappearing.
 */
export function promptBlockLabel(id: string): string {
  return PROMPT_BLOCKS[id]?.label ?? id;
}

/** The layer badge of a block id, or nothing for an id the table does not know. */
export function PromptLayerBadge({ id, source }: { id: string; source?: string }) {
  const layer = PROMPT_BLOCKS[id]?.layer;
  return layer ? <span className={`prompt-layer-badge prompt-layer-${layer}`} title={PROMPT_LAYER_LABELS[layer]}>
    {source ?? PROMPT_LAYER_LABELS[layer]}
  </span> : null;
}

export function shortHash(hash: string): string {
  return hash.slice(0, 12);
}

/**
 * A `?` affordance carrying a plain-language explanation.
 *
 * The bubble is CSS-rendered rather than a native `title`: the browser's own
 * tooltip waits out a 1–2s hover delay, never appears on touch, and cannot be
 * styled — operators read that as the `?` simply not working. A `button`
 * (not a `span`) so it is focusable and announced without a `tabIndex` hack;
 * the text is exposed once, through the accessible name.
 *
 * It renders through a PORTAL, fixed to the viewport. The provenance panel is
 * nested inside five clipping ancestors (`.detail-body`, `.detail-panel`,
 * `.view-scroll`, `.workspace`, `.app-shell`), so an absolutely-positioned
 * bubble is cut off by whichever edge it crosses no matter how it is anchored.
 */
export function HelpHint({ text }: { text: string }) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [box, setBox] = useState<{ left: number; top: number } | null>(null);

  const place = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(300, window.innerWidth - 2 * VIEWPORT_MARGIN);
    // Centre on the `?`, then pull back inside whichever viewport edge it
    // crosses, so a hint near the panel edge stays fully readable.
    const centered = rect.left + rect.width / 2 - width / 2;
    const left = Math.min(
      Math.max(centered, VIEWPORT_MARGIN),
      window.innerWidth - width - VIEWPORT_MARGIN,
    );
    setBox({ left, top: rect.bottom + 8 });
  }, []);

  const hide = useCallback(() => setBox(null), []);

  // A click that PINS the bubble open. Touch devices have no hover at all, so
  // without this the hint is unreachable there; pinning also lets a mouse user
  // move the pointer into the bubble to select or magnify its text.
  const [pinned, setPinned] = useState(false);
  const dismiss = useCallback(() => {
    setPinned(false);
    setBox(null);
  }, []);

  useEffect(() => {
    if (!box) return;
    // The panel scrolls under a fixed bubble, so close on any scroll or resize
    // rather than letting it hang detached from the `?` it belongs to.
    const onScrollOrResize = () => dismiss();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        dismiss();
        anchorRef.current?.focus();
      }
    };
    // Any click outside the trigger closes a pinned bubble, the same way a
    // popover does — otherwise a tap on touch leaves it stuck open.
    const onPointerDown = (event: PointerEvent) => {
      if (!anchorRef.current?.contains(event.target as Node)) {
        dismiss();
      }
    };
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [box, dismiss]);

  return (
    <button
      aria-expanded={box !== null}
      aria-label={text}
      className="help-hint"
      onBlur={() => {
        // A pinned bubble survives blur; only the hover-opened one closes.
        if (!pinned) hide();
      }}
      onClick={() => {
        if (pinned) {
          dismiss();
          return;
        }
        setPinned(true);
        place();
      }}
      onFocus={place}
      onMouseEnter={place}
      onMouseLeave={() => {
        if (!pinned) hide();
      }}
      ref={anchorRef}
      type="button"
    >
      <HelpCircle aria-hidden="true" size={12} />
      {box && typeof document !== "undefined"
        ? createPortal(
          <span
            // Pointer-interactive only once pinned: a hover bubble that
            // accepted the pointer would sit between the cursor and whatever
            // is underneath it.
            className={pinned ? "help-hint-bubble pinned" : "help-hint-bubble"}
            style={{ left: box.left, top: box.top }}
          >
            {text}
          </span>,
          document.body,
        )
        : null}
    </button>
  );
}

/** Keeps a viewport-positioned bubble clear of the window edges. */
const VIEWPORT_MARGIN = 12;

export type FunnelStageTone = "normal" | "error";

export interface FunnelStage {
  key: "candidateBlocks" | "parsedBlocks" | "extractedComments";
  label: string;
  /** What this number counts, shown in the stage's help tooltip. */
  help: string;
  value: number;
  /** Loss relative to the previous stage; 0 when nothing was dropped. */
  dropped: number;
  tone: FunnelStageTone;
}

export interface FunnelView {
  stages: FunnelStage[];
  /** True when review feedback was actually dropped: unparsed candidates, or schema-failed blocks whose comments were lost. */
  hasParseLoss: boolean;
  parseLoss: number;
  /** Schema-failed blocks that coincide with actually-dropped comments. */
  schemaErrors: number;
  /** Schema violations the extractor compensated for — comments still published. */
  recoveredSchemaErrors: number;
  /** Comment entries the payload offered that never reached GitLab. */
  rejectedComments: number;
}

/**
 * Derive the operator-facing view of the review extraction funnel.
 *
 * `candidateBlocks > parsedBlocks` means the reporter saw comment blocks it
 * could not parse, so review feedback was silently dropped before it ever
 * reached GitLab. `reviewParseFailure` additionally records blocks that
 * JSON-parsed but failed the review payload schema — but extraction is
 * best-effort and often compensates (e.g. a missing `category` still yields a
 * usable comment), so a schema error only reads as loss when comments were
 * actually dropped. Whether comments were dropped is decided by
 * `rejectedComments` — recorded by the reporter in the same unit as
 * `extractedComments` — because `parsedBlocks - extractedComments` compares
 * blocks against comments and is therefore meaningless in both directions: a
 * single block carrying one good and one rejected comment reports 1/1/1, while
 * several blocks holding few comments look lossy but are not. Compensated
 * drift is surfaced as a neutral protocol notice instead.
 */
export function buildFunnelView(funnel: ReviewExtractionFunnel, parseFailure?: ReviewParseFailure): FunnelView {
  const parseLoss = Math.max(0, funnel.candidateBlocks - funnel.parsedBlocks);
  const extractLoss = Math.max(0, funnel.parsedBlocks - funnel.extractedComments);
  // Records written before the reporter counted rejections fall back to the old
  // block-based approximation rather than silently reading as lossless.
  const recordedRejections = parseFailure?.rejectedComments;
  // Records written before the reporter counted rejections keep the old
  // block-based approximation as a gate only — it is not a comment count, so it
  // never reaches the operator-facing wording.
  const rejectedComments = typeof recordedRejections === "number" ? Math.max(0, recordedRejections) : 0;
  const hasCommentLoss = typeof recordedRejections === "number" ? rejectedComments > 0 : Boolean(parseFailure) && extractLoss > 0;
  const recordedSchemaErrors = parseFailure?.schemaErrors ?? 0;
  const schemaErrors = hasCommentLoss ? recordedSchemaErrors : 0;
  const recoveredSchemaErrors = hasCommentLoss ? 0 : recordedSchemaErrors;
  return {
    hasParseLoss: parseLoss > 0 || hasCommentLoss,
    parseLoss,
    schemaErrors,
    recoveredSchemaErrors,
    rejectedComments,
    stages: [
      {
        key: "candidateBlocks",
        label: "候选块",
        help: "Agent 输出里被识别为评审结果的代码块数量。每个块是一段 JSON，可能携带零条或多条评论。",
        value: funnel.candidateBlocks,
        dropped: 0,
        tone: "normal",
      },
      {
        key: "parsedBlocks",
        label: "已解析块",
        help: "其中成功解析出内容的块。少于候选块意味着有评审结果没能读出来，已经丢失。",
        value: funnel.parsedBlocks,
        dropped: parseLoss,
        tone: parseLoss > 0 ? "error" : "normal",
      },
      {
        key: "extractedComments",
        label: "提取评论",
        help: "最终发往 GitLab 的评论条数。它统计的是评论而非块，所以低于「已解析块」是正常的——一个块可以只说「无问题」。",
        value: funnel.extractedComments,
        // Deliberately NOT `parsedBlocks - extractedComments`: that subtracts
        // comments from BLOCKS, so a single clean block reporting no issues
        // rendered as "-1" loss. Only a reporter-recorded rejection count is
        // a real comment-level drop.
        dropped: hasCommentLoss ? rejectedComments : 0,
        tone: hasCommentLoss ? "error" : "normal",
      },
    ],
  };
}

function funnelAlertLabel(view: FunnelView): string {
  const parts: string[] = [];
  if (view.parseLoss > 0) {
    parts.push(`${view.parseLoss} 个候选块未解析`);
  }
  if (view.rejectedComments > 0) {
    parts.push(`${view.rejectedComments} 条评论被拒绝`);
  }
  if (view.schemaErrors > 0) {
    parts.push(`${view.schemaErrors} 个块未通过评审协议校验`);
  }
  return parts.join("，");
}

export function ReviewExtractionFunnelPanel({
  funnel,
  parseFailure,
}: {
  funnel: ReviewExtractionFunnel;
  parseFailure?: ReviewParseFailure;
}) {
  const view = buildFunnelView(funnel, parseFailure);
  return (
    <section className="provenance-section">
      <header className="provenance-section-head">
        <h3>评审提取漏斗</h3>
        <HelpHint text="Agent 的评审结果要经过三步才会变成 GitLab 上的评论：先在输出里找到评审代码块，再解析出内容，最后取出其中的评论。这里显示每一步还剩多少，用来判断有没有评审意见在中途丢失。" />
        {view.hasParseLoss ? (
          <span className="provenance-flag error">
            <AlertTriangle size={13} />
            {funnelAlertLabel(view)}
          </span>
        ) : view.recoveredSchemaErrors > 0 ? (
          <span className="provenance-flag muted">
            {view.recoveredSchemaErrors} 个块存在协议偏差（已兼容提取）
          </span>
        ) : (
          <span className="provenance-flag ok">
            <CheckCircle2 size={13} />
            无解析丢失
          </span>
        )}
      </header>
      <div className="funnel-stages">
        {view.stages.map((stage) => (
          <div className={stage.tone === "error" ? "funnel-stage error" : "funnel-stage"} key={stage.key}>
            <span>
              {stage.label}
              <HelpHint text={stage.help} />
            </span>
            <strong>{stage.value}</strong>
            {stage.dropped > 0 ? <em>-{stage.dropped}</em> : null}
          </div>
        ))}
      </div>
      {parseFailure && parseFailure.details.length > 0 ? (
        <ul className="parse-failure-details">
          {parseFailure.details.map((detail, index) => (
            <li key={index}>
              <strong>{detail.kind === "schema" ? "协议校验" : "JSON 解析"}</strong>
              {detail.path ? <code>{detail.path}</code> : null}
              <span>{detail.message}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

const routedOutcomeLabels: Record<string, string> = {
  used: "已接管方法",
  "missing-capability": "未接管（历史记录）",
  unavailable: "不可用",
};

/** `text:<scopeKind>[:<scopeRef>]` (D17) as the layer the panel names. */
export function routedTextLayerLabel(skill: string): string {
  const [, scopeKind, ...rest] = skill.split(":");
  const scopeRef = rest.join(":");
  if (scopeKind === "system") return "系统层";
  if (scopeKind === "group") return scopeRef ? ` group ${scopeRef} ` : " group 层";
  return "项目层";
}

/** The slot-bound skill (with its supplementary text, D19) or text (stage 4, D17), or the historical legacy-skill-pack flag for old tasks. */
function RoutingFlag({ composition }: { composition: PromptComposition }) {
  const routed = composition.routedSkill;
  if (routed?.kind === "text") {
    return (
      <span className="provenance-flag ok">
        <CheckCircle2 size={13} />
        {`${routed.role} 槽位 · 槽位方法论：来自${routedTextLayerLabel(routed.skill)}的文本`}
      </span>
    );
  }
  if (routed) {
    const ok = routed.outcome === "used";
    return (
      <span className={ok ? "provenance-flag ok" : "provenance-flag muted"}>
        {ok ? <CheckCircle2 size={13} /> : null}
        {`${routed.role} 槽位 · ${routed.skill}${routed.packageSha ? ` @ ${shortHash(routed.packageSha)}` : ""}${routed.hasText ? " + 自定义补充" : ""} · ${routedOutcomeLabels[routed.outcome] ?? routed.outcome}`}
        {routed.detail ? <HelpHint text={routed.detail} /> : null}
      </span>
    );
  }
  if (composition.feSkillsSnapshotHit === undefined && composition.feSkillsStatus === undefined) {
    return <span className="provenance-flag muted">未绑定槽位技能，使用通用方法</span>;
  }
  return (
    <span className={composition.feSkillsSnapshotHit ? "provenance-flag ok" : "provenance-flag muted"}>
      {composition.feSkillsSnapshotHit ? <CheckCircle2 size={13} /> : null}
      {composition.feSkillsSnapshotHit ? "命中 legacy-skill-pack 快照" : "未命中 legacy-skill-pack 快照"}
      <HelpHint text={feSkillsHintText(composition)} />
    </span>
  );
}

/**
 * Historical (pre stage 4): why the prompt carried no legacy-skill-pack snapshot.
 *
 * `feSkillsSnapshotHit` is only ever false-with-a-reason when the probe ran, so
 * the probe status is the explanation: no probe record at all means the
 * deployment never pointed at a skills tree. Nothing here is inferred beyond
 * what the record states.
 */
export function feSkillsHintText(composition: PromptComposition): string {
  if (composition.feSkillsSnapshotHit) {
    const count = composition.feSkillsSkills?.length;
    return count
      ? `提示词里注入了 ${count} 个来自 legacy-skill-pack 目录的技能。`
      : "提示词里注入了来自 legacy-skill-pack 目录的技能。";
  }
  if (composition.feSkillsStatus === "unavailable") {
    return "探测 legacy-skill-pack 目录失败或目录不存在，本次提示词改用内置方法论，未注入任何技能。";
  }
  if (composition.feSkillsStatus === "degraded") {
    return "legacy-skill-pack 目录可读但部分技能缺失或不可读，本次没有技能进入提示词。";
  }
  if (composition.feSkillsStatus === "available") {
    return "legacy-skill-pack 目录可用，但本次任务没有匹配到需要注入的技能。";
  }
  return "本次运行没有 legacy-skill-pack 探测记录，通常是部署未配置 the legacy skill directory。";
}

const promptBlockSources: Record<string, string> = {
  "task-statement": "任务约定",
  "project-prompt": "项目全局 Prompt",
  "project-profile": "项目画像",
  "merge-request-context": "GitLab 上下文",
  "issue-context": "GitLab 上下文",
};

function promptBlockSource(id: string, composition: PromptComposition): string | undefined {
  if (id === "routed-skill" && composition.routedSkill) {
    return composition.routedSkill.kind === "text" ? "槽位文本" : "技能包";
  }
  return promptBlockSources[id];
}

export function PromptCompositionPanel({
  availableOrdinals,
  composition,
  taskId,
}: {
  /** Ordinals whose text is still retained; absent means none are openable. */
  availableOrdinals?: number[];
  composition: PromptComposition;
  taskId?: string;
}) {
  const [openBlock, setOpenBlock] = useState<number | null>(null);
  const [fullText, setFullText] = useState(false);
  const hashes = [
    { label: "提示词哈希", hash: composition.promptHash },
    ...composition.blocks.map((block, index) => ({ label: `${index + 1}. ${block.id}`, hash: block.hash })),
  ];
  const textId = useId();
  return (
    <section className="provenance-section prompt-composition">
      <header className="provenance-section-head prompt-composition-head">
        <div>
          <h3>本次 Prompt</h3>
          <p>{composition.blocks.length} 个块 · 按组装顺序</p>
        </div>
        {taskId && availableOrdinals?.length ? (
          <button className="text-button" data-testid="prompt-full-text" onClick={() => setFullText(true)} type="button">
            查看全文
          </button>
        ) : null}
      </header>
      <ol className="prompt-block-list">
        {/*
          Keyed by index as well as id: PromptCompositionTracker.toBlocks()
          only guarantees build order, not id uniqueness. Today every trigger
          branch tracks a given id at most once, but that is a property of how
          the branches are written rather than a contract, so the key does not
          rely on it.
        */}
        {composition.blocks.map((block, index) => {
          // The ordinal IS the build order, which is what the server keyed the
          // stored text by — so it matches this list position exactly.
          const openable = taskId && availableOrdinals?.includes(index);
          const expanded = openBlock === index;
          const blockTextId = `${textId}-${index}`;
          const body = (
            <>
              <span className="prompt-block-index">{index + 1}</span>
              <div className="prompt-block-main">
                <strong title={block.id}>{promptBlockLabel(block.id)}</strong>
                <small title={block.hash}>{block.id} · {shortHash(block.hash)}</small>
              </div>
              <span className="prompt-block-source"><PromptLayerBadge id={block.id} source={promptBlockSource(block.id, composition)} /></span>
            </>
          );
          return openable ? (
            <li className="prompt-block-item" key={`${block.id}-${index}`}>
              <button aria-controls={blockTextId} aria-expanded={expanded} className="prompt-block openable"
                onClick={() => setOpenBlock(expanded ? null : index)} type="button">
                {body}
                <ChevronDown aria-hidden="true" size={14} />
              </button>
              <div id={blockTextId} hidden={!expanded}>
                {expanded ? <PromptBlockText hash={block.hash} ordinal={index} taskId={taskId} /> : null}
              </div>
            </li>
          ) : (
            // Not clickable: composition is kept for the life of the task, but
            // the text has its own much shorter TTL, so an older task lists its
            // blocks with nothing to open.
            <li className="prompt-block" key={`${block.id}-${index}`}>{body}</li>
          );
        })}
        {/*
          #61: blocks the shell deliberately did NOT inject because an legacy-skill-pack
          skill owns them. Rendered in the same list, after the injected blocks
          and without an index, because they occupy no position in the prompt —
          but visible, so a deliberate skip cannot be mistaken for a block
          silently dropped by a bug.
        */}
        {(composition.skippedBlocks ?? []).map((block, index) => (
          <li className="prompt-block skipped" key={`skipped-${block.id}-${index}`}>
            <span className="prompt-block-index" aria-hidden="true">—</span>
            <div className="prompt-block-main">
              <strong title={block.id}>{promptBlockLabel(block.id)}</strong>
              <small>{block.id}</small>
              <span className="prompt-block-skip-reason" title={block.reason}>
                {`已交由 /${block.ownedBy} 承接（${block.verdict}）`}
              </span>
            </div>
            <code>未注入</code>
          </li>
        ))}
      </ol>
      {composition.blocks.length === 0 ? <EmptyPanel label="该任务未记录提示词块。" /> : null}
      {composition.blocks.length > 0 && !availableOrdinals?.length ? (
        <p className="prompt-text-unavailable">正文未保留或已过期。仍可查看块的顺序、来源和哈希。</p>
      ) : null}
      <details className="prompt-composition-technical">
        <summary>哈希与技术标识</summary>
        <dl className="prompt-composition-hashes">
          {hashes.map(({ label, hash }) => (
            <div className="prompt-composition-hash" key={label}>
              <dt>{label}</dt>
              <dd><code>{hash}</code></dd>
            </div>
          ))}
        </dl>
        <RoutingFlag composition={composition} />
      </details>
      {fullText && taskId ? <PromptFullTextDialog onClose={() => setFullText(false)} taskId={taskId} /> : null}
    </section>
  );
}

/**
 * The task's whole prompt, coloured by layer with the same view as the
 * binding preview (slot-prompt-preview-plan Q9). Rebuilt by the server from
 * the stored block texts, which carry the same retention as a single block.
 */
function PromptFullTextDialog({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const [view, setView] = useState<PromptSegmentsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    let cancelled = false;
    fetchPromptSegments(taskId)
      .then((loaded) => { if (!cancelled) setView(loaded); })
      .catch((loadError: unknown) => {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : String(loadError));
      });
    return () => { cancelled = true; };
  }, [taskId]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      aria-label="提示词全文"
      className="skill-dialog prompt-preview-dialog"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
      }}
      ref={dialogRef}
    >
      <div className="skill-dialog-inner">
        <header className="skill-dialog-head">
          <span className="skill-dialog-title">
            <FileText aria-hidden="true" size={14} />
            <strong>提示词全文</strong>
          </span>
          <button aria-label="关闭" className="skill-dialog-close" onClick={onClose} type="button">
            <X aria-hidden="true" size={15} />
          </button>
        </header>
        <div className="skill-dialog-body prompt-preview-body">
          <PromptLayerLegend />
          {view && !view.complete ? <p className="run-pref-note">部分块的文本已过期或未保存，下面只显示仍保留的部分。</p> : null}
          {view && !view.fullyTracked ? (
            <p className="run-pref-note">该任务早于完整分块记录：任务说明、结果契约、用户指令等内联文本当时未单独记录，不在此显示。</p>
          ) : null}
          {error ? (
            <p className="skill-dialog-error">{error}</p>
          ) : view ? (
            <PromptSegmentsText segments={view.segments} testId="prompt-full-text-body" />
          ) : (
            <LoadingPanel label="正在加载提示词全文…" />
          )}
        </div>
        <footer className="skill-dialog-foot">
          <span>按块重建：块与块之间的空行已规整，文本已脱敏。</span>
        </footer>
      </div>
    </dialog>
  );
}

function PromptBlockText({ hash, ordinal, taskId }: {
  hash: string;
  ordinal: number;
  taskId: string;
}) {
  const [block, setBlock] = useState<PromptBlockContent | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchPromptBlock(taskId, ordinal)
      .then((loaded) => {
        if (cancelled) return;
        if (loaded.contentHash === hash) setBlock(loaded);
        else setError("正文与本次提示词的记录不匹配。");
      })
      .catch((loadError: unknown) => {
        if (cancelled) return;
        const status = loadError instanceof ApiError ? loadError.status : undefined;
        setError(status === 404 ? "该块的正文已不可用。" : status === 401 || status === 403
          ? "当前账号无法读取该块的正文。" : "提示词正文加载失败。请折叠后重试。");
      });
    return () => { cancelled = true; };
  }, [hash, ordinal, taskId]);

  return (
    <div className="prompt-block-content">
      {error ? <p role="alert">{error}</p> : block
        ? <pre className="prompt-block-text">{block.content}</pre>
        : <LoadingPanel label="正在加载提示词内容…" />}
    </div>
  );
}

/**
 * legacy-skill-pack availability, as recorded by `probeFeSkills()` at task preparation
 * time. Deliberately a section of its own, NOT folded into 提示词构成: the two
 * facts are independent and routinely disagree.
 *
 * `composition.feSkillsSnapshotHit` is `skills.some(s => s.source === "project")`
 * (apps/server/src/prompts.ts:118) — a property of the *prompt*, and the project
 * scan that produces those snapshots is gated on `isFeSkillsTask(task)`
 * (worker.ts:2516). The probe is ungated ("deliberately queryable on EVERY
 * task", worker.ts:2148). So any non-legacy-skill-pack trigger with a healthy
 * the legacy skill directory is `available` *and* `snapshotHit: false` — by construction, not
 * by fault. Each flag therefore keeps its own header and its own vocabulary
 * (可用/降级/不可用 vs 快照命中), and that one benign pair gets an explicit row
 * so the reader is not left to infer it.
 */
const feSkillsStatusLabels: Record<string, string> = {
  available: "legacy-skill-pack 可用",
  degraded: "legacy-skill-pack 降级",
  unavailable: "legacy-skill-pack 不可用",
};

/**
 * `feSkillsProbeFromJson` (apps/server/src/prisma-store.ts:2480) validates
 * `status` only as *a string*, so a value outside the union can reach the UI.
 * Naming it as unknown beats relabelling it into one of the three known states,
 * which would assert a fact the record does not contain.
 */
export function feSkillsStatusLabel(status: string): string {
  return feSkillsStatusLabels[status] ?? `legacy-skill-pack 状态未知（${status}）`;
}

/** Unrecognised statuses fail closed: an uninterpretable status is not evidence of health. */
export function feSkillsStatusTone(status: string): "ok" | "muted" | "error" {
  if (status === "available") return "ok";
  if (status === "degraded") return "muted";
  return "error";
}

export function FeSkillsProbePanel({ probe, snapshotHit }: { probe: FeSkillsProbe; snapshotHit?: boolean }) {
  const tone = feSkillsStatusTone(probe.status);
  const skills = probe.skills ?? [];
  const missing = probe.missing ?? [];
  return (
    <section className="provenance-section">
      <header className="provenance-section-head">
        <h3>legacy-skill-pack 探针（历史记录）</h3>
        <span className={`provenance-flag ${tone}`}>
          {tone === "ok" ? <CheckCircle2 size={13} /> : tone === "error" ? <AlertTriangle size={13} /> : null}
          {feSkillsStatusLabel(probe.status)}
        </span>
      </header>
      <div className="provenance-hash">
        <span>探测目录</span>
        <code title={probe.dir}>{probe.dir ?? "未配置 the legacy skill directory"}</code>
      </div>
      <div className="provenance-hash">
        <span>探测时间</span>
        <code>{probe.probedAt ? formatTime(probe.probedAt) : "未记录"}</code>
      </div>
      {probe.probeError ? (
        <div className="provenance-hash">
          <span>探针异常</span>
          <code>{probe.probeError}</code>
        </div>
      ) : null}
      {probe.status === "available" && snapshotHit === false ? (
        <p className="legacy-skill-pack-note">探针可用，但该触发类型未向提示词注入 legacy-skill-pack 快照。</p>
      ) : null}
      <ol className="prompt-block-list">
        {skills.map((skill, index) => (
          <li className="prompt-block" key={`${skill.name}-${index}`}>
            <span className="prompt-block-index">{index + 1}</span>
            <div className="prompt-block-main">
              <strong title={skill.name}>{skill.name}</strong>
              {/*
                The full 64-char hash is rendered as selectable element text, not
                hidden behind title=. The whole point of the recorded hash is to
                be pasted into a comparison between two tasks weeks apart; a
                tooltip cannot be selected or copied.
              */}
              <code className="legacy-skill-pack-hash">{skill.contentHash}</code>
            </div>
            <span className="legacy-skill-pack-capability">
              {skill.capabilities?.length ? skill.capabilities.join("、") : "无声明能力"}
            </span>
          </li>
        ))}
      </ol>
      {skills.length === 0 ? <EmptyPanel label="该任务未匹配到任何 legacy-skill-pack 技能。" /> : null}
      {missing.length > 0 ? (
        <ul className="parse-failure-details">
          {missing.map((token, index) => (
            <li key={index}>
              <strong>缺失</strong>
              <code>{token}</code>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

export function PromptProvenancePanel({
  availableOrdinals,
  task,
}: {
  availableOrdinals?: number[];
  task: Task;
}) {
  const { promptComposition, reviewExtractionFunnel, reviewParseFailure, feSkillsProbe } = task;
  if (!promptComposition && !reviewExtractionFunnel && !feSkillsProbe) {
    return <EmptyPanel label="该任务未记录提示词构成与评审提取漏斗。" />;
  }
  return (
    <div className="provenance-body">
      {reviewExtractionFunnel ? (
        <ReviewExtractionFunnelPanel funnel={reviewExtractionFunnel} parseFailure={reviewParseFailure} />
      ) : null}
      {promptComposition
        ? (
          <PromptCompositionPanel
            availableOrdinals={availableOrdinals}
            composition={promptComposition}
            key={`${task.id}:${promptComposition.promptHash}`}
            taskId={task.id}
          />
        )
        : null}
      {/* Historical tasks only: the legacy-skill-pack probe was removed in stage 4. */}
      {feSkillsProbe ? (
        <FeSkillsProbePanel probe={feSkillsProbe} snapshotHit={promptComposition?.feSkillsSnapshotHit} />
      ) : null}
    </div>
  );
}
