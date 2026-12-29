import { Fragment, createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";
import { Link } from "react-router-dom";
import { generatedReasonText, hunkLines, isTestPath, reviewFileDefinition, type DiffFile, type DiffHunk, type DiffLine, type IntentConflict, type NormalizedReviewView, type NormalizedUnit, type ProfileFilteredFinding, type ReviewViewI18nOccurrence, type ReviewViewI18nSnapshot } from "@ci-agent/shared";

import type { ReviewViewBackend } from "./backend.ts";
import { ContextGap, requestReveal } from "./ContextGap.tsx";
import { Composer, DraftNote, OutdatedSection, Thread, type CommentEnv, type ComposerTarget } from "./Comments.tsx";
import {
  draftsByRow,
  orderedSelection,
  rowDomId,
  rowKey,
  rowsInSelection,
  threadsByRow,
  type CommentBuffer,
  type CommentControls,
  type GapLineSelection,
  type LineSelection,
  type OutdatedPlacement,
} from "./comments.ts";
import {
  computeCodeFoldRanges,
  resolveFoldVisibility,
  type CodeFoldRange,
  type CodeFoldRow,
  type CodeFoldVisibility,
} from "./code-fold.ts";
import {
  gapSpec,
  initialGapState,
  remainingRange,
  visibleGapLines,
  type ExpandedLine,
  type GapState,
} from "./context-expand.ts";
import type { HoverFiles, LazyLines } from "./hooks.ts";
import { HighlightedLine } from "./HighlightedLine.tsx";
import { changedRanges, diagnosticsByLine, lineRuns, probeAddress, probeRanges, probeSides, tokensByLine, type HoverToolbarState, type IndexedToken, type Run } from "./hover.ts";
import { DiagnosticRow, HoverToolbarStatus, PeekSlotRow, tokenAddress, type PaneProps } from "./HoverViews.tsx";
import { peekSlotId } from "./peek.ts";
import { occurrencesByLine } from "./i18n.ts";
import { I18nInlineBadge, I18nToolbarControls, type I18nCardController } from "./I18nViews.tsx";
import { fileLineCount, highlightFile, peekFileSyntax, rowSyntax, type FileSyntax, type SyntaxSpan } from "./syntax.ts";
import { CopyPathButton } from "./CopyButton.tsx";
import { Icon } from "./icons.tsx";
import { stickyTop } from "./layout.ts";
import { tip } from "./Tooltip.tsx";
import { FindingTrackFileList, FindingTrackRows, unplacedTrackItems, type FindingTrackIndex } from "./FindingTrackViews.tsx";
import { FilteredDot } from "./ProfileFilteredViews.tsx";
import { markLabel, marksAtRow, type KeyLineMark, type KeyLineMarks } from "./keylines.ts";
import { MoveTrigger } from "./MovePreview.tsx";
import { fileWithLines, lazyStatus } from "./lazy.ts";
import {
  annotationLabel,
  conflictLines,
  fileSegments,
  filePath,
  fileSourceUrl,
  hunkAnnotations,
  unitFiles,
  type Annotation,
  type ReviewIndex,
} from "./model.ts";
import { fileEntry, filesSearch, fileToggleIds, hunkOwnerLabel, progressOf, triviaSummary, unitSearch, type Progress } from "./navigation.ts";
import { BinaryPreview, RoleTag } from "./ReadabilityViews.tsx";
import { discussionCounts, fileFoldKey, hunkRange, isBlankHeaderClick, isFileClosed, isHunkClosed, type FoldContext } from "./fold.ts";
import { circledNumber, hunkLineCounts, isPreviewableImage, mergeRequestDiffUrl, roleOf, type OrderedFiles } from "./readability.ts";
import {
  formatKeepsOriginal,
  formatRows,
  indentChange,
  indentColumns,
  indentHint,
  inlineHighlights,
  isFolded,
  isMovedLine,
  leadingWhitespace,
  lineMove,
  moveBadges,
  moveBadgePrefix,
  moveBadgeSuffix,
  splitRows,
  stackedRows,
  triviaFoldLabel,
  wrapBadge,
  type DiffRow,
  type MoveBadge,
} from "./trivia.ts";

export type DiffMode = "stacked" | "split";

export interface ComposerState {
  selection: LineSelection;
  fileId: string;
  buffer: CommentBuffer;
  commentOpen: boolean;
}

export interface GapComposerState {
  selection: GapLineSelection;
  fileId: string;
  buffer: CommentBuffer;
  commentOpen: boolean;
}

/** Everything the diff needs, from the workspace; shared by the unit page and the file view. */
export interface DiffEnv {
  /** `guide`: the diff-first page (§15.1.5), files in reading order with unit labels and side notes. */
  page: "unit" | "files" | "guide";
  /** The scroll target must exist before navigation or focus restoration runs. */
  targetHunkId: string | null;
  locatingNote: boolean;
  content: NormalizedReviewView;
  /** The view is still GENERATING: placeholder owners read「整理中」rather than「未完成」(§17.1). */
  generating: boolean;
  index: ReviewIndex;
  depth: string;
  mode: DiffMode;
  wrap: boolean;
  /** §13.9「显示原始 diff」: every line as git printed it; off means the smart view. */
  rawDiff: boolean;
  projectUrl: string;
  baseSha: string;
  headSha: string;
  viewed: ReadonlySet<string>;
  /** §19.3.4 comparison hunks whose every line a later commit changed again: no 已看, folded. */
  rewritten?: ReadonlySet<string>;
  /**
   * §19.3.4 comparison hunks that only take back an earlier commit of the MR (delete what it added,
   * restore what it removed): they net out of the full diff, so no 已看 either, but stay open.
   */
  undone?: ReadonlySet<string>;
  /**
   * §19.5.1 hunks the reader saw on an earlier version whose code changed since:
   *「看过后有改动」, linking to「自上次查看以来」.
   */
  changedSinceSeen?: { hunkIds: ReadonlySet<string>; fromSha: string; href: string };
  /** §19.6.1 the previous review's findings on this head, by line. */
  findingTrack?: FindingTrackIndex;
  /** project-profile-design §2.2.10: findings the profile filter kept off GitLab, by `path\0line` (new side). */
  profileFiltered?: ReadonlyMap<string, ProfileFilteredFinding[]>;
  /** §19.3.4 full-diff hunks seen in part (from a comparison):「已看 3/7 行」. */
  partlySeen?: ReadonlyMap<string, { seen: number; total: number }>;
  viewedEditable: boolean;
  /** Signed in with GitLab, for reads that need the reader's token when comments are off. */
  signedIn?: boolean;
  /** `fileIds`: a file's own box was (un)ticked, which (un)folds the file with its hunks (§15.1.7). */
  toggleViewed: (hunkIds: string[], seen: boolean, fileIds?: string[]) => void;
  /** §15.1.7 folding: defaults, the viewer's overrides, and how to change them. */
  fold: FoldContext;
  toggleFold: (key: string, closedNow: boolean) => void;
  /** Opens the items and, once rendered, scrolls to the element (a discussion tag's click). */
  openAndScroll: (keys: string[], elementId: string | null) => void;
  expandedTrivia: ReadonlySet<string>;
  toggleTrivia: (hunkId: string) => void;
  omitted: boolean;
  lazy: LazyLines;
  scrollRoot: RefObject<HTMLElement>;
  comments: CommentEnv | null;
  controls: CommentControls;
  outdated: OutdatedPlacement;
  /** The rows being dragged over, or the open composer's. */
  selection: LineSelection | null;
  /** Expanded unchanged lines being dragged over, or the open gap composer's. */
  gapSelection?: GapLineSelection | null;
  /**
   * Pointer down on a line number or「＋」: starts a drag (Shift extends the open composer's selection).
   * `side` is the split-view column the drag starts in; the stacked view leaves it out.
   */
  selectStart: (hunkId: string, row: number, extend: boolean, side?: "old" | "new", questionSide?: "old" | "new") => void;
  /** Keyboard activation: selects (or with Shift extends to) one line and opens the composer at once. */
  selectLine: (hunkId: string, row: number, extend: boolean, side?: "old" | "new", questionSide?: "old" | "new") => void;
  /** The pointer entered a row (stacked) or one column of a row (split, `side`) during a drag. */
  selectEnter: (hunkId: string, row: number, side?: "old" | "new") => void;
  selectGapStart?: (fileId: string, gapKey: string, side: "old" | "new", line: number, extend: boolean) => void;
  selectGapLine?: (fileId: string, gapKey: string, side: "old" | "new", line: number, extend: boolean) => void;
  selectGapEnter?: (fileId: string, gapKey: string, side: "old" | "new", line: number) => void;
  registerGapLines?: (gapKey: string, lines: readonly ExpandedLine[]) => void;
  composer: ComposerState | null;
  gapComposer?: GapComposerState | null;
  composerTarget: ComposerTarget | null;
  archivedQuestions?: boolean;
  askQuestion?: { target: ComposerTarget | null; open: (target: ComposerTarget) => void; addFile: (file: DiffFile, hunk?: DiffHunk) => void };
  closeComposer: () => void;
  suggestion: () => Promise<string | null>;
  onOpenEvidence: (id: string) => void;
  onOpenConflict: (conflict: IntentConflict, trigger: HTMLElement) => void;
  /** Reading-order positions (§15.1.3). */
  numbers: ReadonlyMap<string, number>;
  /** §15.1.4: where a binary image is read from. */
  imageUrl: (fileId: string, side: "old" | "new") => string;
  /** §18.9.3: reads unchanged lines for the "N 行未改动" bars. */
  readLines: ReviewViewBackend["readLines"];
  mergeRequestWebUrl: string;
  /** §15.1.5: hunk id → the unit whose side note hangs there, and how to draw it. */
  sideNotes?: ReadonlyMap<string, string>;
  renderSideNote?: (unitId: string) => ReactNode;
  /** §18.8 hover types and new diagnostics. */
  hover: HoverEnv;
  /** Static i18n preview state; absent when this MR has no i18n snapshot. */
  i18n?: I18nEnv;
  /** §18.11: the shown unit's key lines, marked in the diff (unit page only). */
  keyLines?: KeyLineMarks;
  /**
   * §18.14.3: whether the key lines' pills are drawn in the annotation column. False while the
   * unit sidebar lists them; the accent bar on the row stays either way.
   */
  keyLinePills?: boolean;
  /** §18.14.1: the key line being read, its pill outlined while the pills are drawn. */
  currentKeyLine?: number | null;
  /**
   * §18.14.4: the collapsed unit sidebar. Drawn at the right end of the file header that is stuck
   * (or the first one), above the annotation column — `useStickyHeaders` marks which.
   */
  asideStrip?: ReactNode;
}

/** §18.8: what the diff needs of the hover index. */
export interface HoverEnv {
  files: HoverFiles;
  toolbar: HoverToolbarState;
  onRefresh: () => void;
  /** fileId →「无类型信息」reason, while the applied index is partial. */
  unindexed: ReadonlyMap<string, string>;
  /** The type card's handlers, delegated from each code pane. */
  paneProps: PaneProps;
  /** §18.8.14 `rowDomId` of the row the definition peek is open under; the row gets a slot after it. */
  peekRowId?: string | null;
  openFileReferences?: (anchor: HTMLElement) => void;
}

export interface I18nEnv {
  snapshot: ReviewViewI18nSnapshot;
  enabled: boolean;
  locale: string;
  onToggle: (next: boolean) => void;
  onLocaleChange: (locale: string) => void;
  card: I18nCardController;
}

const DiffContext = createContext<DiffEnv | null>(null);

export function DiffProvider({ env, children }: { env: DiffEnv; children: ReactNode }) {
  return <DiffContext.Provider value={env}>{children}</DiffContext.Provider>;
}

/** The env when there is one: links render without it (a static render in tests); only their cards need it. */
export function useOptionalDiffEnv(): DiffEnv | null {
  return useContext(DiffContext);
}

export function useDiffEnv(): DiffEnv {
  const env = useContext(DiffContext);
  if (!env) throw new Error("DiffProvider is missing");
  return env;
}

/**
 * One file's §18.8 layers, shared by its hunks: the diff's syntax colours
 * (`syntax.ts`) and, once the index slice is here, its tokens and new
 * diagnostics by new-side line.
 */
export interface FileLayers {
  fileId: string;
  syntax: FileSyntax | null;
  tokens: ReadonlyMap<number, IndexedToken[]>;
  /** §18.8.15 the deleted lines' tokens, by old-side line. */
  oldTokens: ReadonlyMap<number, IndexedToken[]>;
  diagnostics: ReturnType<typeof diagnosticsByLine>;
  /**
   * §18.8.4 the sides whose identifier-looking words open a loading card (types not here yet);
   * §18.8.17 `gap`: the expanded unchanged lines, which may still be coming after the diff lines are final.
   */
  probe: { new: boolean; old: boolean; gap: boolean };
  /** Static i18n occurrences indexed by 1-based line number. */
  i18nNew?: ReadonlyMap<number, ReviewViewI18nOccurrence[]>;
  i18nOld?: ReadonlyMap<number, ReviewViewI18nOccurrence[]>;
}

const NO_PROBE = { new: false, old: false, gap: false };
const NO_LAYERS: FileLayers = { fileId: "", syntax: null, tokens: new Map(), oldTokens: new Map(), diagnostics: new Map(), probe: NO_PROBE, i18nNew: new Map(), i18nOld: new Map() };
/** Exported for the render tests only. */
export const FileLayersContext = createContext<FileLayers>(NO_LAYERS);

export interface FileCodeFoldState {
  visibility: CodeFoldVisibility;
  foldedBlocks: ReadonlySet<string>;
  toggleCodeFold: (startKey: string) => void;
  hiddenDiscussions: (range: CodeFoldRange) => number;
}

const NO_CODE_FOLD: FileCodeFoldState = {
  visibility: { startByKey: new Map(), hiddenKeys: new Set(), enclosingFolds: () => [] },
  foldedBlocks: new Set(),
  toggleCodeFold: () => {},
  hiddenDiscussions: () => 0,
};

export const FileCodeFoldContext = createContext<FileCodeFoldState>(NO_CODE_FOLD);

export function hunkFoldRowKey(hunkId: string, row: number): string {
  return `hunk:${hunkId}:${row}`;
}

export function gapFoldRowKey(gapKey: string, side: "old" | "new", line: number): string {
  return `gap:${gapKey}:${side}:${line}`;
}

export function CodeFoldButton({ foldKey, folded, hiddenCount }: { foldKey: string; folded: boolean; hiddenCount: number }) {
  const codeFold = useContext(FileCodeFoldContext);
  const label = folded ? `展开已折叠的 ${hiddenCount} 行代码` : `折叠 ${hiddenCount} 行代码`;
  return (
    <button
      aria-expanded={!folded}
      aria-label={label}
      className={folded ? "rv-code-fold-btn rv-is-folded" : "rv-code-fold-btn"}
      onClick={(event) => {
        event.stopPropagation();
        codeFold.toggleCodeFold(foldKey);
      }}
      title={label}
      type="button"
    >
      <Icon name={folded ? "chevron" : "down"} />
    </button>
  );
}

export function CodeFoldPill({ range }: { range: CodeFoldRange }) {
  const codeFold = useContext(FileCodeFoldContext);
  const discussions = codeFold.hiddenDiscussions(range);
  const label = discussions > 0
    ? `展开已折叠的 ${range.hiddenCount} 行（含 ${discussions} 条讨论）`
    : `展开已折叠的 ${range.hiddenCount} 行`;
  return (
    <button
      aria-label={label}
      className="rv-code-fold-pill"
      onClick={(event) => {
        event.stopPropagation();
        codeFold.toggleCodeFold(range.startKey);
      }}
      title={label}
      type="button"
    >
      <span>⋯ {range.hiddenCount} 行</span>
      {discussions > 0 ? <span className="rv-code-fold-pill-badge">{discussions} 条讨论</span> : null}
    </button>
  );
}

/** Colours of a loaded file, computed off the render path and memoized per view and file. */
function useFileSyntax(file: DiffFile): FileSyntax | null {
  const env = useDiffEnv();
  const key = `${env.baseSha}..${env.headSha}:${file.fileId}:${fileLineCount(file.hunks)}`;
  const [result, setResult] = useState<{ key: string; syntax: FileSyntax | null } | null>(null);
  const hunks = useRef(file.hunks);
  hunks.current = file.hunks;
  const path = filePath(file);
  const peeked = peekFileSyntax(key);
  useEffect(() => {
    if (peeked !== undefined) return;
    let live = true;
    void highlightFile(key, path, hunks.current).then((syntax) => {
      if (live) setResult({ key, syntax });
    });
    return () => {
      live = false;
    };
  }, [key, path, peeked]);
  if (peeked !== undefined) return peeked;
  return result?.key === key ? result.syntax : null;
}

function useFileLayers(file: DiffFile): FileLayers {
  const env = useDiffEnv();
  const { need, active, files, slices, partial, unchangedPending, summary } = env.hover.files;
  useEffect(() => {
    if (!file.binary) need(file.fileId);
  }, [file.binary, file.fileId, need]);
  // §18.8.4 while the index is pending, a slice already written for this file gives its tokens, never its diagnostics.
  const slice = slices[file.fileId];
  const final = active ? files[file.fileId] : undefined;
  const tokens = useMemo(() => tokensByLine(slice), [slice]);
  const oldTokens = useMemo(() => tokensByLine(slice, "old"), [slice]);
  const diagnostics = useMemo(() => diagnosticsByLine(final), [final]);
  const syntax = useFileSyntax(file);
  // §18.8.17 the diff lines are done once the file's slice is final, or final for its diff lines.
  const done = active ? final : slice && (!partial.has(file.fileId) || unchangedPending.has(file.fileId)) ? slice : undefined;
  const gapDone = active ? final : slice && !partial.has(file.fileId) ? slice : undefined;
  const sides = file.binary ? NO_PROBE : probeSides(summary, file, done);
  const probeNew = sides.new;
  const probeOld = sides.old;
  const probeGap = !file.binary && probeSides(summary, file, gapDone).new;
  const probe = useMemo(
    () => (probeNew || probeOld || probeGap ? { new: probeNew, old: probeOld, gap: probeGap } : NO_PROBE),
    [probeNew, probeOld, probeGap],
  );
  const i18nSnapshot = env.i18n?.snapshot;
  const i18nNew = useMemo(() => occurrencesByLine(i18nSnapshot, file.fileId, "new"), [i18nSnapshot, file.fileId]);
  const i18nOld = useMemo(() => occurrencesByLine(i18nSnapshot, file.fileId, "old"), [i18nSnapshot, file.fileId]);
  return useMemo(() => ({ fileId: file.fileId, syntax, tokens, oldTokens, diagnostics, probe, i18nNew, i18nOld }), [diagnostics, file.fileId, i18nNew, i18nOld, oldTokens, probe, syntax, tokens]);
}

/** Provides a loaded file's layers to its hunks' tables (and §13.11 the move card's code). */
export function FileLayersScope({ file, children }: { file: DiffFile; children: ReactNode }) {
  return <FileLayersContext.Provider value={useFileLayers(file)}>{children}</FileLayersContext.Provider>;
}

/**
 * A row's code: its syntax colours (`HighlightedLine`, slice by slice) under
 * the diff's own layers — inline-diff marks, §18.8 hover tokens (one
 * underlined, focusable element each, `data-tok` for the card's delegation)
 * and diagnostic squiggles.
 */
function LayeredLine({
  text,
  spans,
  runs,
  fileId,
  side = "new",
  line,
  gap = false,
  i18nOccurrences,
}: {
  text: string;
  spans: readonly SyntaxSpan[];
  runs: Run[];
  fileId: string;
  side?: "new" | "old";
  line?: number | undefined;
  /** §18.8.17 an expanded unchanged line: its loading words say so (`data-probe` `…#g…`). */
  gap?: boolean;
  i18nOccurrences?: readonly ReviewViewI18nOccurrence[];
}) {
  const env = useOptionalDiffEnv();
  const i18n = env?.i18n;
  const activeBadges = i18n?.enabled && i18nOccurrences && i18nOccurrences.length > 0 ? i18nOccurrences : undefined;
  const badgesByOffset = useMemo(() => {
    if (!activeBadges) return null;
    const map = new Map<number, ReviewViewI18nOccurrence[]>();
    for (const occ of activeBadges) {
      const offset = Math.max(0, Math.min(text.length, occ.endCol - 1));
      const list = map.get(offset) ?? [];
      list.push(occ);
      map.set(offset, list);
    }
    return map;
  }, [activeBadges, text.length]);

  const emittedOffsets = new Set<number>();
  const renderBadgesAt = (offset: number): ReactNode => {
    if (!badgesByOffset || !i18n) return null;
    const list = badgesByOffset.get(offset);
    if (!list || emittedOffsets.has(offset)) return null;
    emittedOffsets.add(offset);
    return list.map((occ, idx) => (
      <I18nInlineBadge
        entry={i18n.snapshot.keys[occ.key]}
        key={`i18n-${offset}-${idx}`}
        locale={i18n.locale}
        occurrence={occ}
        onHover={i18n.card.openHover}
        onLeave={i18n.card.scheduleClose}
        onPin={i18n.card.togglePin}
      />
    ));
  };

  const splitPoints = badgesByOffset ? [...badgesByOffset.keys()].sort((a, b) => a - b) : [];

  const renderPiece = (piece: Run["pieces"][number]) => {
    if (splitPoints.length === 0) {
      let node: ReactNode = <HighlightedLine end={piece.end} spans={spans} start={piece.start} text={text} />;
      if (piece.diagnostic) node = <span className={`rv-diag-range rv-${piece.diagnostic}`}>{node}</span>;
      if (piece.changed) node = <mark className="rv-inline-change">{node}</mark>;
      return <Fragment key={piece.start}>{node}</Fragment>;
    }
    const cuts = splitPoints.filter((pt) => pt > piece.start && pt < piece.end);
    const bounds = [piece.start, ...cuts, piece.end];
    return (
      <Fragment key={piece.start}>
        {bounds.slice(0, -1).map((segStart, idx) => {
          const segEnd = bounds[idx + 1]!;
          let node: ReactNode = <HighlightedLine end={segEnd} spans={spans} start={segStart} text={text} />;
          if (piece.diagnostic) node = <span className={`rv-diag-range rv-${piece.diagnostic}`}>{node}</span>;
          if (piece.changed) node = <mark className="rv-inline-change">{node}</mark>;
          return (
            <Fragment key={segStart}>
              {node}
              {renderBadgesAt(segEnd)}
            </Fragment>
          );
        })}
      </Fragment>
    );
  };

  const content = runs.map((run, position) => {
    const pieces = run.pieces.map(renderPiece);
    // §18.8.4 a word whose types are still loading: no underline, no Tab stop; hovering opens the loading card.
    if (run.probe && line !== undefined) {
      return (
        <span className="rv-ptok" data-probe={probeAddress(fileId, side, line, run.probe.start + 1, gap)} key={position}>
          {pieces}
        </span>
      );
    }
    if (run.token === undefined) return <Fragment key={position}>{pieces}</Fragment>;
    const name = run.pieces.map((piece) => piece.text).join("");
    const slice = env?.hover.files.slices[fileId];
    const def = (side === "old" ? slice?.oldTokens : slice?.tokens)?.[run.token]?.def;
    return (
      <span
        aria-haspopup="dialog"
        aria-label={def?.module ? `查看文件 ${def.path} 的源码和引用` : `查看 ${name} 的类型`}
        className={run.diagnostic ? `rv-tok rv-diag-range rv-${run.diagnostic}` : "rv-tok"}
        data-tok={tokenAddress(fileId, run.token, side)}
        key={position}
        role="button"
        tabIndex={-1}
      >
        {pieces}
      </span>
    );
  });

  // Any remaining badges (e.g. offset at 0 or beyond last run end) render at line end.
  const trailing =
    badgesByOffset && i18n
      ? splitPoints
          .filter((pt) => !emittedOffsets.has(pt))
          .flatMap((pt) =>
            (badgesByOffset.get(pt) ?? []).map((occ, idx) => (
              <I18nInlineBadge
                entry={i18n.snapshot.keys[occ.key]}
                key={`i18n-trail-${pt}-${idx}`}
                locale={i18n.locale}
                occurrence={occ}
                onHover={i18n.card.openHover}
                onLeave={i18n.card.scheduleClose}
                onPin={i18n.card.togglePin}
              />
            )),
          )
      : null;

  return (
    <>
      {content}
      {trailing}
    </>
  );
}

/**
 * §18.8.17 an expanded unchanged line's code (new side, §18.9): the file's
 * tokens on it like any context line — hover, pin, drill-down, peek — or,
 * while they are still coming, loading words. No diagnostics (those stay on
 * the diff's lines).
 */
export function ExpandedLineCode({ line, text, spans }: { line: number; text: string; spans: readonly SyntaxSpan[] }) {
  const layers = useContext(FileLayersContext);
  const runs = lineRuns(text, {
    tokens: layers.tokens.get(line) ?? [],
    ...(layers.probe.gap ? { probes: probeRanges(text, spans) } : {}),
  });
  return <LayeredLine fileId={layers.fileId} gap line={line} runs={runs} side="new" spans={spans} text={text} />;
}

/**
 * §13.11 a diff line of another hunk, shown in the move card: the file's
 * tokens on it as in the diff — new-side tokens on added and context lines,
 * the base's on deleted ones (§18.8.15) — so it hovers, pins and drills the
 * same way. No inline marks or diagnostics.
 */
export function PreviewLineCode({ line, spans }: { line: DiffLine; spans: readonly SyntaxSpan[] }) {
  const layers = useContext(FileLayersContext);
  const deleted = line.kind === "del";
  const number = deleted ? line.oldLine : line.newLine;
  const tokens = number === undefined ? [] : ((deleted ? layers.oldTokens : layers.tokens).get(number) ?? []);
  const probing = number !== undefined && (deleted ? layers.probe.old : layers.probe.new);
  const runs = lineRuns(line.text, { tokens, ...(probing ? { probes: probeRanges(line.text, spans) } : {}) });
  return <LayeredLine fileId={layers.fileId} line={number} runs={runs} side={deleted ? "old" : "new"} spans={spans} text={line.text} />;
}

const SIGNS = { add: "+", del: "−", context: "" } as const;

function AnnotationButtons({ notes }: { notes: Annotation[] | undefined }) {
  const env = useDiffEnv();
  if (!notes?.length) return null;
  return (
    <>
      {notes.map((note) => {
        if (note.kind === "conflict") {
          return (
            <button
              className="rv-annotation rv-conflict"
              data-conflict-id={note.conflict.conflictId}
              key={note.conflict.conflictId}
              onClick={(event) => env.onOpenConflict(note.conflict, event.currentTarget)}
              type="button"
            >
              <Icon name="conflict" />
              冲突 {note.conflict.sides.length}
            </button>
          );
        }
        const { evidence } = note;
        const unverified = evidence.verification === "unverified";
        return (
          <button
            className={`rv-annotation rv-${evidence.kind}${unverified ? " rv-unverified" : ""}`}
            key={evidence.id}
            onClick={() => env.onOpenEvidence(evidence.id)}
            {...tip(evidence.label)}
            type="button"
          >
            <Icon name={evidence.kind} />
            {annotationLabel(evidence)}
            {unverified ? " · 未核实" : null}
          </button>
        );
      })}
    </>
  );
}

/**
 * Line number that starts (or, with Shift, extends) a selection; plain text when comments are off,
 * and for the old number of a reindented pair shown as context (the line itself is the new one).
 */
function LineNumber({ hunk, row, number, side, plain = false, path }: { hunk: DiffHunk; row: number; number: number | undefined; side: "old" | "new"; plain?: boolean; path?: string }) {
  const env = useDiffEnv();
  if (number === undefined) return null;
  // §2.2.10 方案 A: a grey dot beside a new-side line a filtered finding was on.
  const dot = side === "new" && path && env.profileFiltered ? <FilteredDot items={env.profileFiltered.get(`${path}\0${number}`)} /> : null;
  if (plain || (!env.controls.comment.enabled && !env.askQuestion)) return <>{dot}<span className="rv-line-number">{number}</span></>;
  return (
    <>
    {dot}
    <button
      aria-label={`选择${side === "old" ? "旧" : "新"}代码第 ${number} 行；拖动或按住 Shift 点击可选多行`}
      className="rv-line-select"
      onClick={(event) => {
        // Keyboard activation: pointer events never fired.
        if (event.detail === 0) env.selectLine(hunk.hunkId, row, event.shiftKey, env.mode === "split" ? side : undefined, env.askQuestion ? side : undefined);
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        env.selectStart(hunk.hunkId, row, event.shiftKey, env.mode === "split" ? side : undefined, env.askQuestion ? side : undefined);
      }}
      type="button"
    >
      {number}
    </button>
    </>
  );
}

/**
 * `side`: in the split view, the column the row's comment line is named from.
 * `merged`: a reindented pair shown as one row — the comment lands on the new line (§13.9).
 */
function CommentGutter({
  hunk,
  row,
  number,
  side,
  merged = false,
  beside = false,
}: {
  hunk: DiffHunk;
  row: number;
  number: number;
  side?: "old" | "new";
  merged?: boolean;
  /** §18.10.4: split view, new side — drawn just left of the new line number, not in the old side's gutter. */
  beside?: boolean;
}) {
  const env = useDiffEnv();
  const { comment } = env.controls;
  const mergedTitle = `评论新代码第 ${number} 行；评论旧代码请切到显示原始 diff`;
  return (
    <button
      aria-label={merged ? mergedTitle : `在第 ${number} 行添加评论`}
      className={beside ? "rv-line-add rv-line-add-beside" : "rv-line-add"}
      disabled={!comment.enabled}
      onClick={(event) => {
        if (event.detail === 0) env.selectLine(hunk.hunkId, row, false);
      }}
      onPointerDown={(event) => {
        if (event.button !== 0 || !comment.enabled) return;
        event.preventDefault();
        env.selectStart(hunk.hunkId, row, false, side);
      }}
      title={comment.enabled ? (merged ? mergedTitle : "添加行评论（可拖选多行）") : comment.reason}
      type="button"
    >
      +
    </button>
  );
}

function MoveMarker({ hunk, line }: { hunk: DiffHunk; line: DiffLine }) {
  const env = useDiffEnv();
  const move = lineMove(hunk, line, env.index.hunkById);
  if (!move) return null;
  const { target, group } = move;
  const direction = line.kind === "add" ? "from" : "to";
  const own = line.kind === "add" ? line.newLine : line.oldLine;
  return (
    <MoveTrigger
      className="rv-line-moved"
      direction={direction}
      group={group}
      id={`line:${hunk.hunkId}:${line.kind}:${own ?? ""}`}
      label={`部分移动：${direction === "from" ? "来自" : "移到"} ${target.label}`}
      selfHunkId={hunk.hunkId}
      selfLine={own ?? group.ownFirst}
      target={target}
    >
      <Icon name="move" />
    </MoveTrigger>
  );
}

/** §18.11: a key line's pill at the end of its row — ① and the note's first line, the full note in the tooltip. */
function KeyLinePills({ marks }: { marks: readonly KeyLineMark[] }) {
  const env = useDiffEnv();
  if (marks.length === 0 || env.keyLinePills === false) return null;
  return (
    <span className="rv-keyline-pills">
      {marks.map((mark) => (
        <span
          aria-label={markLabel(mark)}
          className={mark.number === env.currentKeyLine ? "rv-keyline-pill rv-current" : "rv-keyline-pill"}
          key={mark.number}
          role="note"
          tabIndex={0}
          {...tip(markLabel(mark))}
        >
          <span aria-hidden="true" className="rv-keyline-number">
            {circledNumber(mark.number)}
          </span>
          {mark.head ? (
            <span aria-hidden="true" className="rv-keyline-head">
              {mark.head}
            </span>
          ) : null}
        </span>
      ))}
    </span>
  );
}

function keysOf(rows: Array<DiffRow | undefined>): string[] {
  return [...new Set(rows.flatMap((row) => (row ? [row.line, ...(row.partner ? [row.partner] : [])] : [])).map(rowKey))];
}

/** Threads, drafts and the open composer that follow one row. */
function RowExtras({
  hunk,
  file,
  keys,
  threads,
  drafts,
  colSpan,
}: {
  hunk: DiffHunk;
  file: DiffFile;
  keys: string[];
  threads: ReturnType<typeof threadsByRow>;
  drafts: ReturnType<typeof draftsByRow>;
  colSpan: number;
}) {
  const env = useDiffEnv();
  const comments = env.comments;
  if (!comments && !env.askQuestion) return null;
  const rowThreads = keys.flatMap((key) => threads.get(key) ?? []);
  const rowDrafts = keys.flatMap((key) => drafts.get(key) ?? []);
  const lines = hunkLines(hunk);
  const composerHere =
    env.composer !== null &&
    env.composer.selection.hunkId === hunk.hunkId &&
    keys.includes(rowKey(lines[orderedSelection(env.composer.selection).end]!));
  const question = composerHere ? env.askQuestion : undefined;
  const questionTarget = question?.target;
  const commentTarget = composerHere && env.composer?.commentOpen ? env.composerTarget : null;
  if (!questionTarget && (!comments || (!commentTarget && rowThreads.length === 0 && rowDrafts.length === 0))) return null;
  return (
    <tr className="rv-thread-row">
      <td className="rv-thread-cell" colSpan={colSpan}>
        {/* §13.8: the composer sits right under the selected lines, before any existing thread there. */}
        {question && questionTarget && <button className="rv-btn rv-question-trigger" onClick={() => question.open(questionTarget)} type="button">
          <Icon name="lock" />添加到对话
        </button>}
        {comments && commentTarget ? (
          <Composer
            env={comments}
            key={`${file.fileId}-${commentTarget.label}`}
            onCancel={env.closeComposer}
            onDone={env.closeComposer}
            suggestion={env.suggestion}
            target={commentTarget}
            buffer={env.composer!.buffer}
          />
        ) : null}
        {comments && rowThreads.map((discussion) => (
          <Thread discussion={discussion} env={comments} key={discussion.discussionId} />
        ))}
        {comments && rowDrafts.map((draft) => (
          <section className="rv-discussion rv-draft-discussion" key={draft.draftId}>
            <DraftNote draft={draft} env={comments} />
          </section>
        ))}
      </td>
    </tr>
  );
}

/** The indentation of a merged row, with the columns that came (or went) tinted (§13.9). */
function IndentedCode({ text, other, side, rest }: { text: string; other: string; side: "old" | "new"; rest: ReactNode }) {
  const prefix = leadingWhitespace(text);
  const change = indentChange(text, other, side);
  return (
    <>
      <span className="rv-indent-prefix" style={{ width: `${indentColumns(prefix)}ch` }}>
        {prefix}
        {change ? (
          <span
            aria-hidden="true"
            className={change.removed ? "rv-indent-change rv-indent-removed" : "rv-indent-change"}
            style={{ left: `${change.start}ch`, width: `${change.width}ch` }}
          />
        ) : null}
      </span>
      {rest}
    </>
  );
}

/**
 * `variant = "format"`: a format hunk's smart view, the new code once (§13.9).
 * `raw` overrides the toolbar switch (a format hunk's「查看原始改动」).
 */
function DiffTable({ file, hunk, variant, raw: forcedRaw }: { file: DiffFile; hunk: DiffHunk; variant?: "format"; raw?: boolean }) {
  const env = useDiffEnv();
  const [keyboard, setKeyboard] = useState(false);
  const raw = forcedRaw ?? env.rawDiff;
  const owner = env.index.unitByHunkId.get(hunk.hunkId);
  const notes = owner ? hunkAnnotations(hunk, file, owner, env.content, env.index) : new Map<number, Annotation[]>();
  const conflicts = owner ? conflictLines(owner, file) : new Set<number>();
  const path = filePath(file);
  const lines = hunkLines(hunk);
  const rowOf = new Map(lines.map((line, position) => [line, position]));
  const selected = rowsInSelection(env.selection, hunk.hunkId);
  const discussions = env.comments?.state.discussions ?? [];
  const threads = threadsByRow(hunk, discussions);
  const drafts = draftsByRow(hunk, env.comments?.state.drafts ?? []);
  const split = env.mode === "split" && variant !== "format";
  const colSpan = split ? 9 : 7;
  const codeFold = useContext(FileCodeFoldContext);
  const marks = inlineHighlights(hunk, raw);
  const layers = useContext(FileLayersContext);
  /**
   * §18.8: tokens and diagnostics sit on new-side lines; the old column's
   * context lines get colours alone. §18.8.15: a deleted line has its own
   * tokens (computed on base), never diagnostics.
   */
  const onNewSide = (row: DiffRow, side: "old" | "new") => side === "new" && row.line.kind !== "del" && row.line.newLine !== undefined;
  const isDeleted = (row: DiffRow) => row.line.kind === "del" && row.line.oldLine !== undefined;
  const runsOf = (row: DiffRow, side: "old" | "new", from = 0) => {
    const { line } = row;
    const segments = marks.get(line);
    const newSide = onNewSide(row, side);
    const deleted = !newSide && isDeleted(row);
    const spans = rowSyntax(layers.syntax, hunk.hunkId, rowOf.get(line)!, line);
    const probing = (newSide && layers.probe.new) || (deleted && layers.probe.old);
    const runs = lineRuns(
      line.text,
      {
        ...(segments ? { changed: changedRanges(segments) } : {}),
        ...(newSide ? { tokens: layers.tokens.get(line.newLine!) ?? [], diagnostics: layers.diagnostics.get(line.newLine!) ?? [] } : {}),
        ...(deleted ? { tokens: layers.oldTokens.get(line.oldLine!) ?? [] } : {}),
        ...(probing ? { probes: probeRanges(line.text, spans) } : {}),
      },
      from,
    );
    const i18nOccurrences = newSide
      ? layers.i18nNew?.get(line.newLine!)
      : deleted
        ? layers.i18nOld?.get(line.oldLine!)
        : undefined;
    return (
      <LayeredLine
        fileId={layers.fileId}
        i18nOccurrences={i18nOccurrences}
        line={deleted ? line.oldLine : newSide ? line.newLine : undefined}
        runs={runs}
        side={deleted ? "old" : "new"}
        spans={spans}
        text={line.text}
      />
    );
  };
  const diagnosticsOf = (row: DiffRow | undefined, side: "old" | "new") => (row && onNewSide(row, side) ? (layers.diagnostics.get(row.line.newLine!) ?? []) : []);
  // §19.6.1: the previous review's findings at this new-side line.
  const trackOf = (row: DiffRow | undefined) =>
    row && row.line.newLine !== undefined && env.findingTrack ? (env.findingTrack.byLine.get(`${path}\0${row.line.newLine}`) ?? []) : [];
  const hasTokens = layers.tokens.size > 0 || layers.oldTokens.size > 0;
  const tone = (row: DiffRow) => `rv-${row.kind}`;
  const codeClass = (row: DiffRow, extra = "") =>
    `rv-code-cell ${tone(row)}${extra}${row.newLine !== undefined && conflicts.has(row.newLine) ? " rv-conflict-line" : ""}`;
  const isChange = (row: DiffRow) => row.kind === "add" || row.kind === "del";
  const keyMarks = (row: DiffRow | undefined) => marksAtRow(env.keyLines, path, row);
  const rowClass = (rows: Array<DiffRow | undefined>, marked = false) => {
    const classes: string[] = [];
    if (marked) classes.push("rv-keyline-row");
    if (rows.some((row) => row && isChange(row) && isMovedLine(hunk, row.line))) classes.push("rv-move-line");
    if (rows.some((row) => row && selected.has(rowOf.get(row.line)!))) classes.push("rv-selected-code");
    return classes.join(" ") || undefined;
  };
  const code = (row: DiffRow, side: "old" | "new") => {
    return (
      <>
        {isChange(row) ? <MoveMarker hunk={hunk} line={row.line} /> : null}
        <code data-question-file={env.askQuestion || env.archivedQuestions ? file.fileId : undefined}
          data-question-old={env.mode !== "split" && row.kind === "context" ? row.oldLine : undefined}
          data-side={row.kind === "del" ? "old" : side}
          data-number={row.kind === "del" || side === "old" ? row.oldLine : row.newLine}>
          {row.kind === "reindent"
            ? <IndentedCode other={row.partner!.text} rest={runsOf(row, side, leadingWhitespace(row.line.text).length)} side={side} text={row.line.text} />
            : runsOf(row, side)}
        </code>
      </>
    );
  };
  // The merged row's hint, from the deleted line's text to the added line's.
  const hint = (row: DiffRow | undefined) =>
    row?.kind === "reindent" ? (
      <span className="rv-indent-hint">{row.line.kind === "add" ? indentHint(row.partner!.text, row.line.text) : indentHint(row.line.text, row.partner!.text)}</span>
    ) : null;
  const enter = (row: number) => () => env.selectEnter(hunk.hunkId, row);
  // Split view: each column extends the drag on its own side, so a drag down the deleted lines stays on the old side.
  const enterSide = (row: DiffRow, side: "old" | "new") => () => env.selectEnter(hunk.hunkId, rowOf.get(row.line)!, side);
  const tableClass = `rv-diff-table${env.wrap ? " rv-wrap" : ""}${split ? " rv-split-table" : ""}`;
  const rows = variant === "format" ? formatRows(lines) : stackedRows(lines, raw);
  const renderRows = <T extends DiffRow | [DiffRow | undefined, DiffRow | undefined]>(items: T[], render: (item: T) => ReactNode) => {
    if (env.page !== "files" || items.length <= ROWS_PER_GROUP) return <tbody>{items.map(render)}</tbody>;
    const eager = keyboard || env.targetHunkId === hunk.hunkId || env.locatingNote || codeFold.foldedBlocks.size > 0;
    const groups = [];
    for (let i = 0; i < items.length; i += ROWS_PER_GROUP) {
      const batch = items.slice(i, i + ROWS_PER_GROUP);
      if (i === 0 && hunk === file.hunks[0]) {
        groups.push(<tbody key={i}>{batch.map(render)}</tbody>);
        continue;
      }
      groups.push(
        <RowGroup colSpan={colSpan} eager={eager} key={i}
          text={() => batch.map(item => Array.isArray(item) ? item.map(row => row?.line.text).join(" ") : item.line.text).join("\n")}>
          {() => batch.map(render)}
        </RowGroup>,
      );
    }
    return groups;
  };
  return (
    <div
      className="rv-diff-scroll"
      data-hunk={hunk.hunkId}
      {...env.hover.paneProps}
      onFocusCapture={event => {
        // Arrow navigation cycles through every token in the pane.
        if (event.target.matches(":focus-visible")) setKeyboard(true);
      }}
      {...(hasTokens ? { tabIndex: 0, "aria-label": `${path} 的代码；按 Enter 后用方向键查看标识符类型` } : {})}
    >
      <table aria-label={`${path}，${raw ? "原始" : "智能"}，${split ? "并排" : "堆叠"}代码差异`} className={tableClass}>
        <colgroup>
          <col style={{ width: 26 }} />
          {split ? (
            <>
              <col style={{ width: 40 }} />
              <col style={{ width: 18 }} />
              <col />
              <col style={{ width: 40 }} />
              <col className="rv-col-fold" style={{ width: 16 }} />
              <col style={{ width: 18 }} />
              <col />
            </>
          ) : (
            <>
              <col style={{ width: 40 }} />
              <col style={{ width: 40 }} />
              <col className="rv-col-fold" style={{ width: 16 }} />
              <col style={{ width: 18 }} />
              <col />
            </>
          )}
          <col className="rv-col-annotation" style={{ width: 168 }} />
        </colgroup>
          {split
            ? renderRows(splitRows(lines, raw), ([left, right]) => {
                const commentRow = right ?? left!;
                const commentLine = commentRow.line;
                const row = rowOf.get(commentLine)!;
                const foldKey = hunkFoldRowKey(hunk.hunkId, row);
                if (codeFold.visibility.hiddenKeys.has(foldKey)) return null;
                const foldRange = codeFold.visibility.startByKey.get(foldKey);
                const isCodeFolded = foldRange !== undefined && codeFold.foldedBlocks.has(foldKey);
                const keys = keysOf([left, right]);
                const merged = commentRow.kind === "reindent";
                const marks = keyMarks(right);
                const baseClass = rowClass([left, right], marks.length > 0);
                const trClass = isCodeFolded ? (baseClass ? `${baseClass} rv-code-folded-start` : "rv-code-folded-start") : baseClass;
                return (
                  <Fragment key={keys.join("|")}>
                    <tr
                      className={trClass}
                      data-keylines={marks.length ? marks.map((mark) => mark.number).join(" ") : undefined}
                      // A paired row is named by its new side; its old line answers to `data-old-row`, so `side=old&line=` jumps land on it.
                      data-old-row={left && left.line !== commentLine ? rowDomId(hunk.hunkId, left.line) : undefined}
                      id={rowDomId(hunk.hunkId, commentLine)}
                    >
                      <td className="rv-comment-gutter">
                        {/* §18.10.4: the leftmost gutter is the old side's; a row with a new side comments from beside its number. */}
                        {right ? null : <CommentGutter hunk={hunk} merged={merged} number={commentRow.oldLine ?? 0} row={row} side="old" />}
                      </td>
                      {left ? (
                        <>
                          <td className={`rv-number ${tone(left)}`} onPointerEnter={enterSide(left, "old")}>
                            <LineNumber hunk={hunk} number={left.oldLine} plain={merged} row={rowOf.get(left.line)!} side="old" />
                          </td>
                          <td className={`rv-sign ${tone(left)}`} onPointerEnter={enterSide(left, "old")}>
                            {left.kind === "del" ? SIGNS.del : ""}
                          </td>
                          <td className={`rv-code-cell ${tone(left)}`} onPointerEnter={enterSide(left, "old")}>
                            {code(left, "old")}
                            {!right && isCodeFolded && foldRange ? <CodeFoldPill range={foldRange} /> : null}
                          </td>
                        </>
                      ) : (
                        <>
                          <td className="rv-number" />
                          <td className="rv-sign" />
                          <td className="rv-code-cell" />
                        </>
                      )}
                      {right ? (
                        <>
                          <td className={`rv-number rv-number-commentable ${tone(right)}`} onPointerEnter={enterSide(right, "new")}>
                            <CommentGutter beside hunk={hunk} merged={merged} number={right.newLine ?? right.oldLine ?? 0} row={row} side="new" />
                            <LineNumber hunk={hunk} number={right.newLine} path={path} row={rowOf.get(right.line)!} side="new" />
                          </td>
                          <td className={`rv-fold-gutter ${tone(right)}`}>
                            {foldRange ? <CodeFoldButton foldKey={foldKey} folded={isCodeFolded} hiddenCount={foldRange.hiddenCount} /> : null}
                          </td>
                          <td className={`rv-sign ${tone(right)}`} onPointerEnter={enterSide(right, "new")}>
                            {right.kind === "add" ? SIGNS.add : ""}
                          </td>
                          <td
                            className={codeClass(right, " rv-split-border")}
                            data-line={right.newLine ?? ""}
                            data-path={path}
                            onPointerEnter={enterSide(right, "new")}
                          >
                            {code(right, "new")}
                            {isCodeFolded && foldRange ? <CodeFoldPill range={foldRange} /> : null}
                          </td>
                        </>
                      ) : (
                        <>
                          <td className="rv-number" />
                          <td className="rv-fold-gutter">
                            {foldRange ? <CodeFoldButton foldKey={foldKey} folded={isCodeFolded} hiddenCount={foldRange.hiddenCount} /> : null}
                          </td>
                          <td className="rv-sign" />
                          <td className="rv-code-cell rv-split-border" />
                        </>
                      )}
                      <td className={`rv-annotation-cell${merged ? " rv-reindent" : ""}`}>
                        <KeyLinePills marks={marks} />
                        {hint(right)}
                        {right?.newLine !== undefined ? <AnnotationButtons notes={notes.get(right.newLine)} /> : null}
                      </td>
                    </tr>
                    {diagnosticsOf(right, "new").map((diagnostic, position) => (
                      <DiagnosticRow colSpan={colSpan - 1} diagnostic={diagnostic} key={`diag-${position}`} />
                    ))}
                    <FindingTrackRows colSpan={colSpan - 1} items={trackOf(right)} />
                    {env.hover.peekRowId === rowDomId(hunk.hunkId, commentLine) ? <PeekSlotRow colSpan={colSpan} rowId={env.hover.peekRowId} /> : null}
                    <RowExtras colSpan={colSpan} drafts={drafts} file={file} hunk={hunk} keys={keys} threads={threads} />
                  </Fragment>
                );
              })
            : renderRows(rows, (item) => {
                const row = rowOf.get(item.line)!;
                const foldKey = hunkFoldRowKey(hunk.hunkId, row);
                if (codeFold.visibility.hiddenKeys.has(foldKey)) return null;
                const foldRange = codeFold.visibility.startByKey.get(foldKey);
                const isCodeFolded = foldRange !== undefined && codeFold.foldedBlocks.has(foldKey);
                const keys = keysOf([item]);
                const merged = item.kind === "reindent";
                const marks = keyMarks(item);
                const baseClass = rowClass([item], marks.length > 0);
                const trClass = isCodeFolded ? (baseClass ? `${baseClass} rv-code-folded-start` : "rv-code-folded-start") : baseClass;
                return (
                  <Fragment key={rowKey(item.line) + item.line.kind}>
                    <tr
                      className={trClass}
                      data-keylines={marks.length ? marks.map((mark) => mark.number).join(" ") : undefined}
                      id={rowDomId(hunk.hunkId, item.line)}
                      onPointerEnter={enter(row)}
                    >
                      <td className={`rv-comment-gutter${merged ? " rv-reindent" : ""}`}>
                        <CommentGutter hunk={hunk} merged={merged} number={item.newLine ?? item.oldLine ?? 0} row={row} />
                      </td>
                      <td className={`rv-number ${tone(item)}`}>
                        <LineNumber hunk={hunk} number={item.oldLine} plain={merged} row={row} side="old" />
                      </td>
                      <td className={`rv-number ${tone(item)}`}>
                        <LineNumber hunk={hunk} number={item.newLine} path={path} row={row} side="new" />
                      </td>
                      <td className={`rv-fold-gutter ${tone(item)}`}>
                        {foldRange ? <CodeFoldButton foldKey={foldKey} folded={isCodeFolded} hiddenCount={foldRange.hiddenCount} /> : null}
                      </td>
                      <td className={`rv-sign ${tone(item)}`}>{isChange(item) ? SIGNS[item.line.kind] : ""}</td>
                      <td className={codeClass(item)} data-line={item.newLine ?? ""} data-path={path}>
                        {code(item, "new")}
                        {isCodeFolded && foldRange ? <CodeFoldPill range={foldRange} /> : null}
                      </td>
                      <td className={`rv-annotation-cell${merged ? " rv-reindent" : ""}`}>
                        <KeyLinePills marks={marks} />
                        {hint(item)}
                        {item.newLine !== undefined ? <AnnotationButtons notes={notes.get(item.newLine)} /> : null}
                      </td>
                    </tr>
                    {diagnosticsOf(item, "new").map((diagnostic, position) => (
                      <DiagnosticRow colSpan={colSpan - 1} diagnostic={diagnostic} key={`diag-${position}`} />
                    ))}
                    <FindingTrackRows colSpan={colSpan - 1} items={trackOf(item)} />
                    {env.hover.peekRowId === rowDomId(hunk.hunkId, item.line) ? <PeekSlotRow colSpan={colSpan} rowId={env.hover.peekRowId} /> : null}
                    <RowExtras colSpan={colSpan} drafts={drafts} file={file} hunk={hunk} keys={keys} threads={threads} />
                  </Fragment>
                );
              })}
      </table>
    </div>
  );
}

// Paint one desktop viewport with the file, without waiting for a second observer round trip.
const ROWS_PER_GROUP = 48;

function RowGroup({ colSpan, eager, text, children }: { colSpan: number; eager: boolean; text: () => string; children: () => ReactNode }) {
  const { ref, near } = useNearViewport<HTMLTableSectionElement>(true);
  return (
    <tbody ref={ref}>
      {near || eager ? children() : <tr><td colSpan={colSpan}><pre className="rv-row-text">{text()}</pre></td></tr>}
    </tbody>
  );
}

/**
 * §13.9: a format hunk in the smart view — the new code once, a band to see the original lines.
 * A thread or draft on a deleted line keeps the original lines shown, so it is never hidden.
 */
function FormatBody({ file, hunk }: { file: DiffFile; hunk: DiffHunk }) {
  const env = useDiffEnv();
  const [original, setOriginal] = useState(false);
  const commented = new Set([
    ...threadsByRow(hunk, env.comments?.state.discussions ?? []).keys(),
    ...draftsByRow(hunk, env.comments?.state.drafts ?? []).keys(),
  ]);
  const kept = formatKeepsOriginal(hunk, commented);
  const shown = original || kept;
  return (
    <div className="rv-format-body">
      <div className="rv-format-band">
        <span className="rv-format-label">
          <Icon name="wrap" />
          仅格式调整
        </span>
        {kept ? (
          <span>原始改动上有讨论，已展开</span>
        ) : (
          <button aria-expanded={shown} className="rv-text-button" onClick={() => setOriginal(!original)} type="button">
            {shown ? "收起原始改动" : "查看原始改动"}
          </button>
        )}
      </div>
      {shown ? <DiffTable file={file} hunk={hunk} raw /> : <DiffTable file={file} hunk={hunk} variant="format" />}
    </div>
  );
}

/** §13.3 the hunk head's 移动自 / 移动到 badges (a partial move's read「3 行移动到 …」): hover previews, click jumps. */
export function MoveBadgeLinks({ badges, selfHunkId }: { badges: MoveBadge[]; selfHunkId: string }) {
  const env = useOptionalDiffEnv();
  const self = env?.index.hunkById.get(selfHunkId)?.hunk;
  return (
    <>
      {badges.map((badge) => (
        <MoveTrigger
          className="rv-move-badge"
          direction={badge.direction}
          {...(badge.group ? { group: badge.group } : {})}
          id={`badge:${selfHunkId}:${badge.direction}:${badge.target.hunkId}:${badge.target.line}`}
          key={`${badge.direction}-${badge.target.hunkId}-${badge.target.line}`}
          label={badge.text}
          selfHunkId={selfHunkId}
          selfLine={badge.group?.ownFirst ?? (self ? (badge.direction === "from" ? self.newStart : self.oldStart) : 0)}
          target={badge.target}
        >
          <Icon name="move" />
          {moveBadgePrefix(badge)}
          <span className="rv-mono">{badge.target.label}</span>
          {badge.edited ? <span className="rv-move-badge-edited">{moveBadgeSuffix(badge)}</span> : null}
          <Icon name="arrow" />
        </MoveTrigger>
      ))}
    </>
  );
}

function AddToQuestion({ file, hunk }: { file: DiffFile; hunk?: DiffHunk }) {
  const { askQuestion } = useDiffEnv();
  if (!askQuestion || file.binary) return null;
  return (
    <button className="rv-icon-btn rv-question-add" type="button"
      aria-label={hunk ? "将变更块 " + hunkRange(hunk) + " 添加到对话" : "将文件 " + filePath(file) + " 添加到对话"}
      {...tip(hunk ? "添加此变更块到智能问答" : "添加此文件到智能问答")}
      onClick={() => askQuestion.addFile(file, hunk)}>
      <Icon name="plus" />
    </button>
  );
}

/** One hunk: owner link (file view), trivia fold, move badges, the @@ heading with its own 已看, the table. */
function HunkBlock({ file, hunk }: { file: DiffFile; hunk: DiffHunk }) {
  const env = useDiffEnv();
  const owner = env.index.unitByHunkId.get(hunk.hunkId);
  const folded = isFolded(hunk, env.expandedTrivia);
  const foldLabel = triviaFoldLabel(hunk);
  const badges = moveBadges(hunk, env.index.hunkById);
  const wrapped = wrapBadge(hunk);
  const note = env.sideNotes?.get(hunk.hunkId);
  // Generated files never fold here: their <details> already is the fold, and they never count as viewed.
  const closed = !file.generated && isHunkClosed(hunk.hunkId, env.fold);
  const rewritten = env.rewritten?.has(hunk.hunkId) ?? false;
  const undone = env.undone?.has(hunk.hunkId) ?? false;
  const partly = env.partlySeen?.get(hunk.hunkId);
  const changedSince = env.changedSinceSeen?.hunkIds.has(hunk.hunkId) && !env.viewed.has(hunk.hunkId) ? env.changedSinceSeen : undefined;
  const changedTag = changedSince ? (
    <Link className="rv-changed-since-tag" to={changedSince.href} {...tip(`你在 ${changedSince.fromSha.slice(0, 7)} 看过这里，之后的提交改了它；点击查看自上次查看以来的改动`)}>
      看过后有改动
    </Link>
  ) : null;
  const seenBox = file.generated ? null : rewritten ? (
    <span className="rv-hunk-rewritten" tabIndex={0} {...tip("这段改动又被之后的提交改过，最新版本里已不是这样；到「全部改动」或更新的提交里看")}>
      已被后续提交改写
    </span>
  ) : undone ? (
    <span className="rv-hunk-rewritten" tabIndex={0} {...tip("这段改动撤回了本 MR 更早提交里的改动（删掉它加的行，或恢复它删的行），合起来相对目标分支没有变化，所以「全部改动」里看不到它，也无需标已看")}>
      撤回了本 MR 早先的改动
    </span>
  ) : (
    <label className="rv-hunk-seen">
      {partly && !env.viewed.has(hunk.hunkId) ? (
        <span className="rv-hunk-partly" {...tip("在按提交查看时看过其中一部分行")}>
          已看 {partly.seen}/{partly.total} 行
        </span>
      ) : null}
      <input
        aria-label={`标记 ${hunk.hunkId} 已看`}
        checked={env.viewed.has(hunk.hunkId)}
        disabled={!env.viewedEditable}
        onChange={(event) => env.toggleViewed([hunk.hunkId], event.currentTarget.checked)}
        type="checkbox"
      />
      已看
    </label>
  );
  const foldButton = file.generated ? null : (
    <button
      aria-expanded={!closed}
      aria-label={closed ? "展开此 hunk" : "折叠此 hunk"}
      className="rv-fold-btn"
      onClick={() => env.toggleFold(hunk.hunkId, closed)}
      title={closed ? "展开此 hunk" : "折叠此 hunk"}
      type="button"
    >
      <Icon name={closed ? "chevron" : "down"} />
    </button>
  );
  // §18.8.16 (4): a click on the header's blank part does what the fold button does.
  const toggleOnBlank = (event: ReactMouseEvent<HTMLElement>) => {
    if (!file.generated && isBlankHeaderClick(event)) env.toggleFold(hunk.hunkId, closed);
  };
  const ownerLabel = (
    <>
      {env.page === "guide" && owner ? (
        <Link className="rv-owner-link rv-guide-owner" to={unitSearch(owner.unitId, env.depth)}>
          {owner.placeholder ? (
            <span className="rv-placeholder-owner">{hunkOwnerLabel(owner, env.content, env.generating)}</span>
          ) : (
            <span>
              <span className="rv-order-number">{circledNumber(env.numbers.get(owner.unitId) ?? 0)}</span>
              {owner.title}
              <RoleTag role={roleOf(owner)} />
            </span>
          )}
          <Icon name="arrow" />
        </Link>
      ) : null}
      {env.page === "files" && owner ? (
        <Link className="rv-owner-link" to={unitSearch(owner.unitId, env.depth, hunk.hunkId)}>
          {owner.placeholder ? (
            <span className="rv-placeholder-owner">{hunkOwnerLabel(owner, env.content, env.generating)}</span>
          ) : (
            <span>
              单元 <span className="rv-mono">{owner.unitId}</span> · {owner.title}
              {owner.synthetic ? <span className="rv-mini-badge">合成单元</span> : null}
            </span>
          )}
          <Icon name="arrow" />
        </Link>
      ) : null}
    </>
  );
  if (closed) {
    const counts = hunkLineCounts([hunk]);
    const folded = (
      <>
        {ownerLabel}
        <div className="rv-hunk-folded rv-fold-header" onClick={toggleOnBlank}>
          {foldButton}
          <span className="rv-mono rv-hunk-folded-range">{hunkRange(hunk)}</span>
          <AddToQuestion file={file} hunk={hunk} />
          {counts.additions === null ? null : (
            <span className="rv-hunk-folded-stats">
              <span className="rv-ok">+{counts.additions}</span>
              <span className="rv-danger">−{counts.deletions}</span>
            </span>
          )}
          <DiscussionTag fileId={file.fileId} hunkIds={[hunk.hunkId]} />
          {changedTag}
          {seenBox}
        </div>
      </>
    );
    return (
      <div className={note && env.renderSideNote ? "rv-hunk rv-hunk-with-note" : "rv-hunk"} id={`rv-hunk-${hunk.hunkId}`}>
        {note && env.renderSideNote ? (
          <>
            <div className="rv-hunk-main">{folded}</div>
            {env.renderSideNote(note)}
          </>
        ) : (
          folded
        )}
      </div>
    );
  }
  const body = (
    <>
      {ownerLabel}
      {foldLabel ? (
        <div className="rv-trivia-fold">
          <button aria-expanded={!folded} className="rv-trivia-toggle" onClick={() => env.toggleTrivia(hunk.hunkId)} type="button">
            <Icon name={folded ? "chevron" : "down"} />
            <span>{foldLabel}</span>
            <span>{folded ? "展开" : "收起"}</span>
          </button>
        </div>
      ) : null}
      {folded ? null : (
        <>
          {badges.length > 0 || wrapped ? (
            <div className="rv-hunk-badges">
              {wrapped ? (
                <span className="rv-wrap-badge" tabIndex={0} {...tip("外面新增了一层（例如 <div>、if、try），里面的行只改了缩进，合并成一行显示；打开「显示原始 diff」可看逐行增删")}>
                  <Icon name="enclose" />
                  {wrapped}
                </span>
              ) : null}
              <MoveBadgeLinks badges={badges} selfHunkId={hunk.hunkId} />
            </div>
          ) : null}
          <div className={file.generated ? "rv-hunk-heading" : "rv-hunk-heading rv-fold-header"} onClick={toggleOnBlank}>
            {foldButton}
            <span className="rv-mono">{hunkRange(hunk)}</span>
            {changedTag}
            <AddToQuestion file={file} hunk={hunk} />
            {seenBox}
          </div>
          {hunk.trivia === "format" && !env.rawDiff ? <FormatBody file={file} hunk={hunk} /> : <DiffTable file={file} hunk={hunk} />}
        </>
      )}
    </>
  );
  return (
    <div className={note && env.renderSideNote ? "rv-hunk rv-hunk-with-note" : "rv-hunk"} id={`rv-hunk-${hunk.hunkId}`}>
      {note && env.renderSideNote ? (
        <>
          <div className="rv-hunk-main">{body}</div>
          {env.renderSideNote(note)}
        </>
      ) : (
        body
      )}
    </div>
  );
}

function FileBody({ file, shownHunkIds }: { file: DiffFile; shownHunkIds: ReadonlySet<string> | "all" }) {
  const env = useDiffEnv();
  const [gapStates, setGapStates] = useState<Record<string, GapState>>({});
  const [foldedBlocks, setFoldedBlocks] = useState<ReadonlySet<string>>(() => new Set());

  const segments = useMemo(() => {
    if (file.binary || file.hunks.length === 0) return [];
    const shown = shownHunkIds === "all" ? new Set(file.hunks.map((hunk) => hunk.hunkId)) : shownHunkIds;
    return fileSegments(file, shown);
  }, [file, shownHunkIds]);

  const path = filePath(file);
  const discussions = env.comments?.state.discussions ?? [];
  const drafts = env.comments?.state.drafts ?? [];

  const codeFoldValue = useMemo<FileCodeFoldState>(() => {
    if (segments.length === 0) return NO_CODE_FOLD;
    const foldRows: CodeFoldRow[] = [];
    const discussionCountsByRowKey = new Map<string, number>();
    const addDisc = (key: string, count: number) => {
      if (count > 0) discussionCountsByRowKey.set(key, (discussionCountsByRowKey.get(key) ?? 0) + count);
    };
    const gapDiscByLine = new Map<number, number>();
    const gapSide = file.change === "deleted" ? "old" : "new";
    for (const d of discussions) {
      if (d.outdated || !d.anchor || d.anchor.hunkId || d.anchor.fileId !== file.fileId) continue;
      if ((d.anchor.endSide ?? d.anchor.side) !== gapSide) continue;
      const line = d.anchor.endLine ?? d.anchor.line;
      gapDiscByLine.set(line, (gapDiscByLine.get(line) ?? 0) + 1);
    }
    for (const dr of drafts) {
      if (dr.discussionId || dr.outdated || !dr.anchor || dr.anchor.hunkId || dr.anchor.fileId !== file.fileId) continue;
      if ((dr.anchor.endSide ?? dr.anchor.side) !== gapSide) continue;
      const line = dr.anchor.endLine ?? dr.anchor.line;
      gapDiscByLine.set(line, (gapDiscByLine.get(line) ?? 0) + 1);
    }

    let nextBreak = false;
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i]!;
      if (segment.kind === "other-unit") {
        nextBreak = true;
        continue;
      }
      if (segment.kind === "unchanged") {
        const localGapKey = `gap-${segment.start}-${segment.end ?? ""}`;
        const fullGapKey = `${file.fileId}:${localGapKey}`;
        const spec = gapSpec(file, segment.start, segment.end);
        const state = gapStates[localGapKey] ?? initialGapState(spec);
        const prevSeg = segments[i - 1];
        const nextSeg = segments[i + 1];
        const aboveClosed = !file.generated && prevSeg?.kind === "hunk" && isHunkClosed(prevSeg.hunk.hunkId, env.fold);
        const belowClosed = !file.generated && nextSeg?.kind === "hunk" && isHunkClosed(nextSeg.hunk.hunkId, env.fold);
        const visible = visibleGapLines(spec, state, { aboveClosed, belowClosed });
        const pushGapLines = (lines: readonly ExpandedLine[]) => {
          for (const line of lines) {
            const lineNum = spec.side === "old" ? line.oldLine : line.newLine;
            if (lineNum === undefined) continue;
            const key = gapFoldRowKey(fullGapKey, spec.side, lineNum);
            foldRows.push({
              key,
              text: line.text,
              lineNumber: lineNum,
              kind: "expanded",
              ...(nextBreak ? { breakBefore: true } : {}),
            });
            nextBreak = false;
            addDisc(key, gapDiscByLine.get(lineNum) ?? 0);
          }
        };
        pushGapLines(visible.top);
        if (remainingRange(spec, state) !== null || visible.hiddenTop > 0 || visible.hiddenBottom > 0) {
          nextBreak = true;
        }
        pushGapLines(visible.bottom);
        continue;
      }
      const { hunk } = segment;
      const closed = !file.generated && isHunkClosed(hunk.hunkId, env.fold);
      const triviaFolded = isFolded(hunk, env.expandedTrivia);
      if (closed || triviaFolded) {
        nextBreak = true;
        continue;
      }
      const lines = hunkLines(hunk);
      const rowOf = new Map(lines.map((line, idx) => [line, idx]));
      const hThreads = threadsByRow(hunk, discussions);
      const hDrafts = draftsByRow(hunk, drafts);
      const isFormatSmart = hunk.trivia === "format" && !env.rawDiff;
      const split = env.mode === "split" && !isFormatSmart;
      if (split) {
        for (const [left, right] of splitRows(lines, env.rawDiff)) {
          const primary = right ?? left!;
          const rowIdx = rowOf.get(primary.line)!;
          const key = hunkFoldRowKey(hunk.hunkId, rowIdx);
          const lineNumber = primary.newLine ?? primary.oldLine;
          foldRows.push({
            key,
            text: primary.line.text,
            ...(lineNumber !== undefined ? { lineNumber } : {}),
            kind: primary.kind === "del" ? "del" : primary.kind === "add" ? "add" : "context",
            ...(nextBreak ? { breakBefore: true } : {}),
          });
          nextBreak = false;
          for (const rk of keysOf([left, right])) addDisc(key, (hThreads.get(rk)?.length ?? 0) + (hDrafts.get(rk)?.length ?? 0));
        }
      } else {
        const rows = isFormatSmart ? formatRows(lines) : stackedRows(lines, env.rawDiff);
        for (const item of rows) {
          const rowIdx = rowOf.get(item.line)!;
          const key = hunkFoldRowKey(hunk.hunkId, rowIdx);
          const lineNumber = item.newLine ?? item.oldLine;
          foldRows.push({
            key,
            text: item.line.text,
            ...(lineNumber !== undefined ? { lineNumber } : {}),
            kind: item.kind === "del" ? "del" : item.kind === "add" ? "add" : "context",
            ...(nextBreak ? { breakBefore: true } : {}),
          });
          nextBreak = false;
          for (const rk of keysOf([item])) addDisc(key, (hThreads.get(rk)?.length ?? 0) + (hDrafts.get(rk)?.length ?? 0));
        }
      }
    }

    const ranges = computeCodeFoldRanges(foldRows, path);
    const visibility = resolveFoldVisibility(foldRows, ranges, foldedBlocks);
    return {
      visibility,
      foldedBlocks,
      toggleCodeFold: (startKey: string) =>
        setFoldedBlocks((current) => {
          const next = new Set(current);
          if (next.has(startKey)) next.delete(startKey);
          else next.add(startKey);
          return next;
        }),
      hiddenDiscussions: (range: CodeFoldRange) => {
        let count = 0;
        for (let idx = range.startIdx + 1; idx <= range.endIdx; idx += 1) {
          count += discussionCountsByRowKey.get(foldRows[idx]!.key) ?? 0;
        }
        return count;
      },
    };
  }, [discussions, drafts, env.expandedTrivia, env.fold, env.mode, env.rawDiff, file, foldedBlocks, gapStates, path, segments]);

  if (file.binary) {
    return isPreviewableImage(file) ? (
      <BinaryPreview file={file} imageUrl={(side) => env.imageUrl(file.fileId, side)} mergeRequestWebUrl={env.mergeRequestWebUrl} />
    ) : (
      <div className="rv-annotation-info">二进制文件，不显示差异。</div>
    );
  }
  if (file.hunks.length === 0) {
    return <div className="rv-annotation-info">{file.change === "renamed" ? `从 ${file.oldPath} 重命名，内容无变化。` : "没有可显示的差异内容。"}</div>;
  }

  const updateGapState = (gapKey: string, spec: ReturnType<typeof gapSpec>, updater: (current: GapState) => GapState) => {
    setGapStates((prev) => ({
      ...prev,
      [gapKey]: updater(prev[gapKey] ?? initialGapState(spec)),
    }));
  };

  return (
    <FileCodeFoldContext.Provider value={codeFoldValue}>
      {segments.map((segment, index) => {
        if (segment.kind === "unchanged") {
          const gapKey = `gap-${segment.start}-${segment.end ?? ""}`;
          const spec = gapSpec(file, segment.start, segment.end);
          const prevSeg = segments[index - 1];
          const nextSeg = segments[index + 1];
          const aboveClosed = !file.generated && prevSeg?.kind === "hunk" && isHunkClosed(prevSeg.hunk.hunkId, env.fold);
          const belowClosed = !file.generated && nextSeg?.kind === "hunk" && isHunkClosed(nextSeg.hunk.hunkId, env.fold);
          return (
            <ContextGap
              closedAbove={aboveClosed ? prevSeg.hunk.hunkId : undefined}
              closedBelow={belowClosed ? nextSeg.hunk.hunkId : undefined}
              end={segment.end}
              file={file}
              gapKey={`${file.fileId}:${gapKey}`}
              gapState={gapStates[gapKey]}
              key={gapKey}
              onGapStateChange={(updater) => updateGapState(gapKey, spec, updater)}
              start={segment.start}
            />
          );
        }
        if (segment.kind === "other-unit") {
          return (
            <div className="rv-other-hunks" key={`other-${segment.firstHunkId}`}>
              另有 {segment.hunkCount} 个 hunk 属于其他单元
              <Link to={filesSearch(file.fileId, segment.firstHunkId)}>在文件视图中查看 →</Link>
            </div>
          );
        }
        return <HunkBlock file={file} hunk={segment.hunk} key={segment.hunk.hunkId} />;
      })}
      {file.truncated ? <TruncatedNote file={file} /> : null}
    </FileCodeFoldContext.Provider>
  );
}

/** §15.2.4:「此文件被截断，另有 N 行改动不在视图里」, N from the server's coverage when it has the file. */
function TruncatedNote({ file }: { file: DiffFile }) {
  const env = useDiffEnv();
  const omitted = env.content.coverage?.truncatedFiles.find((entry) => entry.fileId === file.fileId)?.omittedLines;
  return (
    <p className="rv-annotation-info rv-truncated-note">
      <Icon name="warning" />
      {omitted ? `此文件被截断，另有 ${omitted} 行改动不在视图里` : "此文件被截断，部分改动不在视图里"}
      {env.mergeRequestWebUrl ? (
        <>
          {" · "}
          <a href={mergeRequestDiffUrl(env.mergeRequestWebUrl)} rel="noopener noreferrer" target="_blank">
            在 GitLab 查看 →
          </a>
        </>
      ) : null}
    </p>
  );
}

/** Keep a visited file mounted so scrolling away preserves folds, expanded context and drafts. */
function useNearViewport<T extends HTMLElement>(enabled: boolean, eager = false) {
  const { scrollRoot } = useDiffEnv();
  const ref = useRef<T>(null);
  const [near, setNear] = useState(eager);
  if (eager && !near) setNear(true);
  useEffect(() => {
    const element = ref.current;
    if (!element || !enabled || near) return;
    if (typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    // A file jump leaves the previous file flush with the top edge. Mounting it moves the target.
    const root = scrollRoot.current;
    const margin = root && element.matches(".rv-diff-file") ? `-${stickyTop(root) + 1}px 0px 400px` : "400px 0px";
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { root, rootMargin: margin },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [scrollRoot, enabled, near]);
  return { ref, near };
}

/** §13.4: placeholder until the file nears the viewport, then loading, then the diff or「加载失败 · 重试」. */
function LazyBody({ file }: { file: DiffFile }) {
  const env = useDiffEnv();
  const status = lazyStatus(env.lazy.state, file.fileId);
  const { need } = env.lazy;
  const { ref, near } = useNearViewport<HTMLDivElement>(status === "idle");
  useEffect(() => {
    if (near && status === "idle") need(file.fileId);
  }, [near, file.fileId, need, status]);
  const lineCount = file.newLineCount ?? file.oldLineCount;
  return (
    <div aria-busy={status === "loading"} className="rv-lazy-body" ref={ref}>
      {status !== "error" ? (
        <div aria-hidden="true">
          <div className="rv-skeleton" />
          <div className="rv-skeleton" />
          <div className="rv-skeleton" />
        </div>
      ) : null}
      <div className="rv-lazy-caption" role={status === "error" ? "alert" : undefined}>
        {status === "loading" ? (
          <>
            <span aria-hidden="true" className="rv-loading-ring" />
            加载中…
          </>
        ) : status === "error" ? (
          <>
            <Icon name="warning" />
            加载失败 · {env.lazy.state.errors[file.fileId]}
            <button className="rv-text-button" onClick={() => env.lazy.retry(file.fileId)} type="button">
              重试
            </button>
          </>
        ) : (
          <>{file.additions + file.deletions} 行变更{lineCount ? ` · 共 ${lineCount} 行` : ""} · 滚动到此处时加载</>
        )}
      </div>
    </div>
  );
}

/**
 * §15.1.7 on a folded file or hunk: unresolved discussions as a warning tag
 * that opens the item and scrolls to the first of them; resolved ones as a
 * grey count; nothing without discussions.
 */
function DiscussionTag({ fileId, hunkIds, includeFileGap = false }: { fileId: string; hunkIds: string[]; includeFileGap?: boolean }) {
  const env = useDiffEnv();
  const counts = discussionCounts(hunkIds, env.comments?.state.discussions ?? [], includeFileGap ? fileId : undefined);
  if (counts.unresolved > 0) {
    return (
      <button
        className="rv-discussion-tag"
        onClick={() => {
          const line = counts.firstUnresolvedGapLine;
          env.openAndScroll([fileFoldKey(fileId), ...hunkIds], !line && counts.firstUnresolvedNoteId ? `rv-note-${counts.firstUnresolvedNoteId}` : null);
          if (line) requestReveal({ fileId, line, first: line, last: line });
        }}
        type="button"
      >
        <Icon name="warning" />
        {counts.unresolved} 条未解决讨论
      </button>
    );
  }
  return counts.resolved > 0 ? <span className="rv-discussion-count">{counts.resolved} 条讨论</span> : null;
}

/** §19.5.1 a file's「N 处看过后有改动」. */
function ChangedSinceCount({ hunkIds }: { hunkIds: readonly string[] }) {
  const env = useDiffEnv();
  const changed = env.changedSinceSeen;
  const count = changed ? hunkIds.filter((hunkId) => changed.hunkIds.has(hunkId) && !env.viewed.has(hunkId)).length : 0;
  return count > 0 ? <span className="rv-changed-since-count">{count} 处看过后有改动</span> : null;
}

function ViewedBox({ label, ids, fileId, progress, withCount }: { label: string; ids: string[]; fileId: string; progress: Progress; withCount: boolean }) {
  const env = useDiffEnv();
  const state = progress.seen === 0 ? "none" : progress.seen === progress.total ? "all" : "some";
  return (
    <label className={state === "all" ? "rv-viewed-label rv-is-done" : "rv-viewed-label"}>
      <input
        aria-label={label}
        checked={state === "all" && progress.total > 0}
        disabled={!env.viewedEditable || ids.length === 0}
        onChange={(event) => env.toggleViewed(ids, event.currentTarget.checked, [fileId])}
        ref={(input) => {
          if (input) input.indeterminate = state === "some";
        }}
        type="checkbox"
      />
      <span>{withCount ? `已看 ${progress.seen}/${progress.total}` : "已看"}</span>
    </label>
  );
}

/** A file of the unit (its hunks only) or of the file view (all of it). */
function FileDiff({ file, unitHunks, target = false }: { file: DiffFile; unitHunks: DiffHunk[] | null; target?: boolean }) {
  const env = useDiffEnv();
  const path = filePath(file);
  const loaded = fileWithLines(file, env.omitted, env.lazy.state);
  // §19.3.4: hunks a later commit rewrote take no 已看, so the file's box leaves them out.
  const toggleIds = fileToggleIds(file, unitHunks ?? "all").filter((hunkId) => !env.rewritten?.has(hunkId) && !env.undone?.has(hunkId));
  const progress = progressOf(toggleIds, env.viewed);
  const outdated = env.comments ? (env.outdated.byFile.get(file.fileId) ?? []) : [];
  const trivia = env.page !== "unit" ? triviaSummary(fileEntry(file, env.viewed).trivia) : "";
  const shownIds = (unitHunks ?? file.hunks).map((hunk) => hunk.hunkId);
  const closed = isFileClosed(file.fileId, toggleIds, shownIds, env.fold);
  const defer = env.page === "files" && !env.omitted && !closed;
  const { ref, near } = useNearViewport<HTMLElement>(defer, target);
  const keepInPlace = useStuckHeaderFold(closed);
  const rowId = `rv-file-${file.fileId}`;
  const showingReferences = env.hover.peekRowId === rowId;
  return (
    <section className={closed ? "rv-diff-file rv-file-closed" : "rv-diff-file"} id={rowId} ref={ref}>
      <div
        className="rv-file-header rv-fold-header"
        onClick={(event) => {
          // §18.8.16 (4): a click on the header's blank part does what the fold button does.
          if (isBlankHeaderClick(event)) env.toggleFold(fileFoldKey(file.fileId), closed);
        }}
        onClickCapture={keepInPlace}
      >
        <button
          aria-expanded={!closed}
          aria-label={closed ? "展开此文件" : "折叠此文件"}
          className="rv-fold-btn"
          onClick={() => env.toggleFold(fileFoldKey(file.fileId), closed)}
          title={closed ? "展开此文件" : "折叠此文件"}
          type="button"
        >
          <Icon name={closed ? "chevron" : "down"} />
        </button>
        <Icon name="file" />
        <a className="rv-file-name" href={fileSourceUrl(env.projectUrl, file, env.baseSha, env.headSha)} rel="noopener noreferrer" target="_blank" {...tip(`${path}：查看此版本的文件来源`)}>
          <code>
            <bdi>{path}</bdi>
          </code>
        </a>
        <CopyPathButton text={path} />
        {env.hover.openFileReferences && reviewFileDefinition(file) && (
          <button type="button" className="rv-text-button" aria-label={`查看文件引用 ${path}`} aria-expanded={showingReferences}
            data-tok={`${file.fileId}#file`} onClick={event => env.hover.openFileReferences?.(event.currentTarget)}>
            查看文件引用
          </button>
        )}
        <span className="rv-file-stats">
          <span className="rv-ok">+{file.additions}</span>
          <span className="rv-danger">−{file.deletions}</span>
        </span>
        {trivia ? <span className="rv-file-trivia-tag">{trivia}</span> : null}
        {env.hover.files.active && env.hover.unindexed.has(file.fileId) ? (
          <span className="rv-info-tag" tabIndex={0} {...tip(env.hover.unindexed.get(file.fileId))}>
            无类型信息
          </span>
        ) : null}
        {closed ? <DiscussionTag fileId={file.fileId} hunkIds={shownIds} includeFileGap /> : null}
        <ChangedSinceCount hunkIds={shownIds} />
        <AddToQuestion file={file} />
        {env.asideStrip ? <div className="rv-aside-strip-slot">{env.asideStrip}</div> : null}
        <ViewedBox
          fileId={file.fileId}
          ids={toggleIds}
          label={`标记 ${path} ${unitHunks ? "本单元的 hunk" : "全部 hunk"}已看`}
          progress={progress}
          withCount={closed || env.page !== "unit"}
        />
      </div>
      {showingReferences && <div id={peekSlotId(rowId)} className="rv-file-references" />}
      {closed ? null : env.comments ? <OutdatedSection discussions={outdated} env={env.comments} /> : null}
      {closed || !env.findingTrack || !loaded ? null : <FindingTrackFileList items={unplacedTrackItems(env.findingTrack, loaded)} />}
      {closed ? null : defer && !near ? (
        <FileText file={file} />
      ) : loaded ? (
        <FileLayersScope file={loaded}>
          <FileBody file={loaded} shownHunkIds={unitHunks ? new Set(unitHunks.map((hunk) => hunk.hunkId)) : "all"} />
        </FileLayersScope>
      ) : (
        <LazyBody file={file} />
      )}
    </section>
  );
}

/** Keep native find and roughly one row of scroll space per line without mounting the interactive tables. */
function FileText({ file }: { file: DiffFile }) {
  const { fold, expandedTrivia } = useDiffEnv();
  return file.hunks.map(hunk => (
    <pre className="rv-file-text" key={hunk.hunkId}>
      {isHunkClosed(hunk.hunkId, fold) || isFolded(hunk, expandedTrivia) ? null : hunkLines(hunk).map(line => line.text).join("\n")}
    </pre>
  ));
}

/**
 * §18.10.3: folding a file from its stuck header (the fold button, or 已看,
 * which folds it) would leave the reader somewhere further down the page;
 * once the file is closed, scroll back so its one-line header sits where it
 * was stuck.
 */
function useStuckHeaderFold(closed: boolean): (event: ReactMouseEvent<HTMLElement>) => void {
  const env = useDiffEnv();
  const pending = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const header = pending.current;
    pending.current = null;
    const main = env.scrollRoot.current;
    if (!closed || !header || !main) return;
    const section = header.parentElement!;
    main.scrollTop += section.getBoundingClientRect().top - main.getBoundingClientRect().top - stickyTop(main);
  }, [closed, env.scrollRoot]);
  return (event) => {
    const header = event.currentTarget;
    const target = event.target instanceof Element ? event.target : null;
    if (!closed && header.dataset.stuck !== undefined && (target?.closest(".rv-fold-btn, .rv-viewed-label") || isBlankHeaderClick(event))) pending.current = header;
  };
}

/** Generated files: collapsed, never part of "已看" (§7). */
function GeneratedFile({ file, unitHunks }: { file: DiffFile; unitHunks: DiffHunk[] | null }) {
  const env = useDiffEnv();
  const loaded = fileWithLines(file, env.omitted, env.lazy.state);
  // Why V3 put the file here (lock file, GitLab's own detection…); older snapshots carry no reason.
  const reason = generatedReasonText(file);
  return (
    <details
      className="rv-static-file"
      onToggle={(event) => {
        if (event.currentTarget.open && !loaded) env.lazy.need(file.fileId);
      }}
    >
      <summary>
        <Icon name="lock" />
        <code>{filePath(file)}</code>
        <CopyPathButton text={filePath(file)} />
        <span className="rv-static-label" title={reason ?? undefined}>{reason ? `${reason} · 不计进度` : "生成 · 静态自动化 · 不计进度"}</span>
        <span className="rv-expand-text">
          展开差异 <Icon name="down" />
        </span>
      </summary>
      <section className="rv-diff-file">
        {loaded ? (
          <FileLayersScope file={loaded}>
            <FileBody file={loaded} shownHunkIds={unitHunks ? new Set(unitHunks.map((hunk) => hunk.hunkId)) : "all"} />
          </FileLayersScope>
        ) : (
          <LazyBody file={file} />
        )}
      </section>
    </details>
  );
}

export function DiffToolbar({
  progress,
  progressLabel = "",
  truncated,
  onModeChange,
  onWrapChange,
  onRawDiffChange,
  onStartReview,
  onExpandAll,
  onCollapseViewed,
  onCollapseAll,
  fullscreen = false,
  onToggleFullscreen,
  onOpenAside,
}: {
  progress: Progress;
  /** §19.3.1 what the count covers in a comparison (「本提交已看」); "" on the full diff. */
  progressLabel?: string;
  /** §15.1.7:「· N 个文件被截断」after the count, or "". */
  truncated: string;
  onModeChange: (mode: DiffMode) => void;
  onWrapChange: (wrap: boolean) => void;
  onRawDiffChange: (raw: boolean) => void;
  onStartReview: () => void;
  onExpandAll: () => void;
  onCollapseViewed: () => void;
  /** §18.10.6「折叠全部」: every file of the page folded to its header line. */
  onCollapseAll: () => void;
  /** §18.10.2: the diff fills the window; the toolbar sticks to its top. */
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  /** §18.14.4: the unit sidebar is closed; this button opens it again. */
  onOpenAside?: () => void;
}) {
  const env = useDiffEnv();
  const reviewing = env.comments?.state.reviewing ?? false;
  const start = env.controls.startReview;
  return (
    <div className={fullscreen ? "rv-diff-toolbar rv-toolbar-sticky" : "rv-diff-toolbar"}>
      <div aria-label="差异布局" className="rv-segmented" role="group">
        <button aria-pressed={env.mode === "stacked"} onClick={() => onModeChange("stacked")} type="button">
          <Icon name="layers" />
          堆叠
        </button>
        <button aria-pressed={env.mode === "split"} onClick={() => onModeChange("split")} type="button">
          <Icon name="split" />
          并排
        </button>
      </div>
      <button aria-pressed={env.wrap} className="rv-wrap-btn" onClick={() => onWrapChange(!env.wrap)} type="button">
        <Icon name="wrap" />
        换行
      </button>
      <button
        aria-checked={env.rawDiff}
        className="rv-raw-toggle"
        onClick={() => onRawDiffChange(!env.rawDiff)}
        role="switch"
        {...tip("关闭时合并仅缩进的行，只在真实变化处着色；打开后逐行显示全部增删")}
        type="button"
      >
        <span aria-hidden="true" className="rv-switch-track" />
        显示原始 diff
      </button>
      <span className="rv-view-count">
        {progressLabel ? `${progressLabel} ${progress.seen}/${progress.total}` : `${progress.seen}/${progress.total} 已看`}{truncated}
      </span>
      <HoverToolbarStatus onRefresh={env.hover.onRefresh} state={env.hover.toolbar} />
      {env.i18n ? (
        <I18nToolbarControls
          enabled={env.i18n.enabled}
          locale={env.i18n.locale}
          onLocaleChange={env.i18n.onLocaleChange}
          onToggle={env.i18n.onToggle}
          snapshot={env.i18n.snapshot}
        />
      ) : null}
      <div aria-label="折叠" className="rv-fold-actions" role="group">
        <button onClick={onExpandAll} {...tip("展开本页全部文件和 hunk")} type="button">
          <Icon name="down" />
          展开全部
        </button>
        <button onClick={onCollapseAll} {...tip("把本页全部文件折叠成一行")} type="button">
          <Icon name="chevron" />
          折叠全部
        </button>
        <button onClick={onCollapseViewed} {...tip("把本页已看的文件和 hunk 折叠")} type="button">
          <Icon name="chevron" />
          折叠已看
        </button>
      </div>
      <span className="rv-diff-legend">
        <Icon name={env.rawDiff ? "code" : "indent"} />
        {env.rawDiff ? "原始 diff" : "智能视图"}
      </span>
      <button
        aria-pressed={reviewing}
        className="rv-review-start"
        disabled={!start.enabled || reviewing}
        onClick={onStartReview}
        title={start.enabled ? (reviewing ? "评审进行中：新评论会先存成 GitLab 草稿" : "开始评审：之后的评论先存成草稿，最后一次性发布") : start.reason}
        type="button"
      >
        {reviewing ? "评审进行中" : "开始评审"}
      </button>
      {onOpenAside ? (
        <button aria-label="打开单元侧栏" aria-pressed="false" className="rv-aside-open-btn" onClick={onOpenAside} {...tip("打开单元侧栏 · ]")} type="button">
          <Icon name="aside" />
        </button>
      ) : null}
      {onToggleFullscreen ? (
        <button
          aria-label={fullscreen ? "退出全屏" : "全屏"}
          aria-pressed={fullscreen}
          className="rv-fullscreen-btn"
          onClick={onToggleFullscreen}
          {...tip(fullscreen ? "退出全屏（f 或 Esc）" : "全屏：diff 占满窗口（f）")}
          type="button"
        >
          <Icon name={fullscreen ? "minimize" : "maximize"} />
        </button>
      ) : null}
    </div>
  );
}

/**
 * The unit page's diff: the unit's hunks grouped by file. §15.1.6 density is
 * the §15.1.7 default fold: a mechanical unit's files show as one line each
 * (path and size), a wiring unit folds the hunks without key lines; the
 * toolbar's「展开全部」opens them.
 */
export function UnitDiff({ unit, toolbar, onExpandAll }: { unit: NormalizedUnit; toolbar: ReactNode; onExpandAll: () => void }) {
  const env = useDiffEnv();
  const files = unitFiles(unit, env.index);
  const role = roleOf(unit);
  const closedHunks = unit.hunkIds.filter((hunkId) => isHunkClosed(hunkId, env.fold) && !env.viewed.has(hunkId)).length;
  const head =
    role === "mechanical" && unit.tier !== "static" ? (
      <div className="rv-density-head">
        <RoleTag role="mechanical" />
        <span className="rv-small rv-muted">机械改动默认只列文件与改动量</span>
        <button className="rv-btn" onClick={onExpandAll} type="button">
          展开全部
        </button>
      </div>
    ) : role === "wiring" && closedHunks > 0 && (env.fold.keyLineHunks?.size ?? 0) > 0 ? (
      <div className="rv-density-head">
        <RoleTag role="wiring" />
        <span className="rv-small rv-muted">接线改动默认只展开含要看的行的 hunk，其余 {closedHunks} 个折叠</span>
        <button className="rv-btn" onClick={onExpandAll} type="button">
          展开全部
        </button>
      </div>
    ) : null;
  // §18.13.9: test files after the code they verify, under「测试」— whether V21 folded them in or the agent put them here.
  const isTest = (entry: (typeof files)[number]) => isTestPath(entry.file.newPath ?? entry.file.oldPath ?? "");
  const tests = files.filter(isTest);
  const code = files.filter((entry) => !isTest(entry));
  const render = ({ file, hunks }: (typeof files)[number]) =>
    file.generated ? <GeneratedFile file={file} key={file.fileId} unitHunks={hunks} /> : <FileDiff file={file} key={file.fileId} unitHunks={hunks} />;
  return (
    <section className="rv-diff-section">
      {toolbar}
      {head}
      {code.map(render)}
      {code.length > 0 && tests.length > 0 ? (
        <h2 className="rv-tests-divider">
          测试 <span className="rv-faint">· {tests.length} 个文件</span>
        </h2>
      ) : null}
      {tests.map(render)}
    </section>
  );
}

/** §15.1.5: the whole diff in reading order, then the files no unit covers. */
export function GuideDiff({ order, toolbar }: { order: OrderedFiles; toolbar: ReactNode }) {
  return (
    <section className="rv-diff-section">
      {toolbar}
      {order.placed.map(({ file }) =>
        file.generated ? <GeneratedFile file={file} key={file.fileId} unitHunks={null} /> : <FileDiff file={file} key={file.fileId} unitHunks={null} />,
      )}
      {order.unassigned.length > 0 ? (
        <>
          <h2 className="rv-unassigned-title">
            未纳入单元的文件 <span className="rv-faint">{order.unassigned.length}</span>
          </h2>
          {order.unassigned.map((file) => (
            <FileDiff file={file} key={file.fileId} unitHunks={null} />
          ))}
        </>
      ) : null}
    </section>
  );
}

/** §13.4 the file view: every file in path order, every hunk, whatever unit owns it. */
export function FilesDiff({ files, toolbar, targetFileId }: { files: DiffFile[]; toolbar: ReactNode; targetFileId: string | null }) {
  return (
    <section className="rv-diff-section">
      {toolbar}
      {files.map((file, index) => file.generated ? <GeneratedFile file={file} key={file.fileId} unitHunks={null} /> : (
        <FileDiff file={file} key={file.fileId} target={index === 0 || file.fileId === targetFileId} unitHunks={null} />
      ))}
    </section>
  );
}
