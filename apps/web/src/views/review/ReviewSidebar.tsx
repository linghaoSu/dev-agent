import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FocusEvent, HTMLAttributes, MouseEvent } from "react";
import { Link } from "react-router-dom";
import type { DiffFile, DiffSnapshot, NormalizedReviewView, NormalizedUnit, ReviewLayout, ReviewViewMeta, ReviewViewProfileFiltered } from "@ci-agent/shared";
import { ProfileFilteredSection } from "./ProfileFilteredViews.tsx";

import { Icon } from "./icons.tsx";
import { ReviewOverlay, tip } from "./Tooltip.tsx";
import { filePath, formatTime, isReviewable, type Depth, type ReviewIndex } from "./model.ts";
import {
  CHANGE_LABELS,
  CHANGE_LETTERS,
  fileExtension,
  filesSearch,
  fileTree,
  fileTypeIcon,
  groupEntries,
  groupSearch,
  hasGroupLevel,
  renamedFrom,
  splitForEllipsis,
  triviaSummary,
  unitSearch,
  type FileEntry,
  type FileTreeNode,
  type GroupEntry,
} from "./navigation.ts";
import { groupRollup, isUnitDone, unitProgress, type GroupRollup } from "./groups.ts";
import { rollupFlags } from "./GroupViews.tsx";
import { pendingGroupLabel, realUnits } from "./partial.ts";
import { AssessmentTag, EntryTag, RoleTag } from "./ReadabilityViews.tsx";
import { entryUnitIds, orderedUnits, roleOf, type OrderedFiles } from "./readability.ts";

/** §18.15: the view's entry units, for the「入口」tag on their rows. */
const EntryUnits = createContext<ReadonlySet<string>>(new Set());

/** Scrolls the main area to an element of the diff-first page. */
function scrollToElement(id: string): void {
  document.getElementById(id)?.scrollIntoView({ block: "start" });
}

function UnitLink({
  unit,
  number,
  current,
  decided,
  agent: _agent,
  depth,
}: {
  unit: NormalizedUnit;
  number: number | undefined;
  current: NormalizedUnit | null;
  decided: ReadonlySet<string>;
  agent: string;
  depth: Depth;
}) {
  const selected = unit.unitId === current?.unitId;
  const entry = useContext(EntryUnits).has(unit.unitId);
  const unorganized = unit.synthetic && unit.tier === "human";
  const classes = ["rv-unit-link", selected ? "rv-selected" : "", unit.synthetic ? "rv-synthetic-unit" : ""].filter(Boolean).join(" ");
  return (
    <Link aria-current={selected ? "page" : undefined} className={classes} to={unitSearch(unit.unitId, depth)}>
      <span className="rv-unit-name">
        {number !== undefined ? <span className="rv-unit-number">{number}</span> : null}
        {entry ? <EntryTag /> : null}
        <span>{unit.title}</span>
      </span>
      <span className="rv-unit-meta">
        <AssessmentTag short unit={unit} />
        <RoleTag role={roleOf(unit)} />
        <span>{unit.hunkCount} 个 hunk</span>
        {unit.conflicts.length > 0 ? <span className="rv-mini-badge rv-conflict-badge">冲突</span> : null}
        {unit.synthetic && !unorganized ? <span className="rv-mini-badge">合成单元</span> : null}
        {decided.has(unit.unitId) ? (
          <span className="rv-ok">
            <Icon name="check" />
            已决定
          </span>
        ) : null}
        {/* §15.1.3: tier and role are the unit's tags now; the agent shows only for the server's own units. */}
        {unit.synthetic ? (
          <span className="rv-agent">
            <Icon name="layers" />
            服务端
          </span>
        ) : null}
      </span>
      {unorganized ? <span className="rv-synthetic-caption">未整理 · 服务端兜底</span> : null}
    </Link>
  );
}

/**
 * §17.1: a group not organized yet is one row, not a list: its title, 「整理中」
 * or「等待中」, and a link to its placeholder page (raw diff, then the group's
 * first unit once it is done).
 */
function PendingGroupRow({ entry, placeholder, label, current, depth }: { entry: GroupEntry; placeholder: NormalizedUnit; label: string; current: NormalizedUnit | null; depth: Depth }) {
  const { group } = entry;
  const selected = current?.unitId === placeholder.unitId;
  return (
    <Link
      aria-current={selected ? "page" : undefined}
      className={selected ? "rv-pending-group rv-selected" : "rv-pending-group"}
      data-group={group.groupId}
      title={group.summary || undefined}
      to={unitSearch(placeholder.unitId, depth)}
    >
      <Icon name="layers" />
      <span className="rv-group-heading">
        <span className="rv-group-name">
          {group.title}
          <span className={label === "整理中" ? "rv-mini-badge rv-running-badge" : "rv-mini-badge"}>{label}</span>
        </span>
        <span className="rv-group-detail">
          <span>{placeholder.hunkCount} 个 hunk</span>
          <span>{label === "未完成" ? "只有原始 diff" : "完成后可看"}</span>
        </span>
      </span>
    </Link>
  );
}

function GroupSection({
  entry,
  rollup,
  open,
  onToggle,
  current,
  currentGroupId,
  decided,
  agent,
  depth,
  numbers,
}: {
  entry: GroupEntry;
  rollup: GroupRollup;
  numbers: Map<string, number>;
  open: boolean;
  onToggle: (groupId: string, open: boolean) => void;
  current: NormalizedUnit | null;
  /** The group page's group, highlighted like a selected unit. */
  currentGroupId: string | null;
  decided: ReadonlySet<string>;
  agent: string;
  depth: Depth;
}) {
  const { group, units, handled } = entry;
  const failed = group.status === "failed";
  const flags = rollupFlags(rollup);
  const selected = currentGroupId === group.groupId;
  const listId = `rv-group-units-${group.groupId}`;
  return (
    <div className={["rv-review-group", handled ? "rv-synthetic-group" : "", open ? "rv-open" : "", selected ? "rv-selected-group" : ""].filter(Boolean).join(" ")} data-group={group.groupId}>
      <div className="rv-group-row">
        <button
          aria-controls={listId}
          aria-expanded={open}
          aria-label={open ? `收起「${group.title}」` : `展开「${group.title}」`}
          className="rv-group-toggle"
          onClick={() => onToggle(group.groupId, !open)}
          type="button"
        >
          <Icon name="chevron" />
        </button>
        <span className="rv-group-heading">
          {/* §18.13.3: the title opens the group page; only the chevron expands. */}
          <Link aria-current={selected ? "page" : undefined} className="rv-group-name" title={group.summary || undefined} to={groupSearch(group.groupId, depth)}>
            {group.title}
            {failed ? <span className="rv-mini-badge rv-unorganized-badge">未整理</span> : null}
          </Link>
          <span className="rv-group-detail">
            {handled ? (
              <>
                <span>服务端归类</span>
                <span>不计进度</span>
              </>
            ) : (
              <>
                <span>
                  已看完 {rollup.progress.seen}/{rollup.progress.total}
                </span>
                {flags.map((flag) => (
                  <span key={flag}>{flag}</span>
                ))}
              </>
            )}
          </span>
          {handled ? null : (
            <span
              aria-label={`${group.title} 已看完进度`}
              aria-valuemax={rollup.progress.total}
              aria-valuemin={0}
              aria-valuenow={rollup.progress.seen}
              className="rv-group-progress"
              role="progressbar"
            >
              <i style={{ width: `${rollup.progress.total ? (rollup.progress.seen / rollup.progress.total) * 100 : 0}%` }} />
            </span>
          )}
        </span>
      </div>
      {open ? (
        <div className="rv-group-units" id={listId}>
          {[...units]
            .sort((left, right) => (numbers.get(left.unitId) ?? 0) - (numbers.get(right.unitId) ?? 0))
            .map((unit) => (
              <UnitLink agent={agent} current={current} decided={decided} depth={depth} key={unit.unitId} number={numbers.get(unit.unitId)} unit={unit} />
            ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * §13.6-1 / §18.13.3:「分组 → 单元」, groups in plan order and units in reading
 * order, numbered across groups (§15.1.3). Groups start collapsed; which are
 * open is the workspace's state, shared with the group graph. The
 * generated-files group comes last.
 */
function GroupedUnits({
  entries,
  current,
  currentGroupId,
  decided,
  agent,
  depth,
  numbers,
  pendingLabel,
  expanded,
  onToggle,
  rollupOf,
}: {
  entries: GroupEntry[];
  numbers: Map<string, number>;
  current: NormalizedUnit | null;
  currentGroupId: string | null;
  decided: ReadonlySet<string>;
  agent: string;
  depth: Depth;
  pendingLabel: (groupId: string) => string;
  expanded: ReadonlySet<string>;
  onToggle: (groupId: string, open: boolean) => void;
  rollupOf: (units: NormalizedUnit[]) => GroupRollup;
}) {
  const main = entries.filter((entry) => !entry.handled);
  const handled = entries.filter((entry) => entry.handled);
  const render = (entry: GroupEntry) =>
    entry.placeholder ? (
      <PendingGroupRow current={current} depth={depth} entry={entry} key={entry.group.groupId} label={pendingLabel(entry.group.groupId)} placeholder={entry.placeholder} />
    ) : (
      <GroupSection
        agent={agent}
        current={current}
        currentGroupId={currentGroupId}
        decided={decided}
        depth={depth}
        entry={entry}
        key={entry.group.groupId}
        numbers={numbers}
        onToggle={onToggle}
        open={expanded.has(entry.group.groupId)}
        rollup={rollupOf(entry.units)}
      />
    );
  return (
    <div className="rv-sidebar-body">
      {main.map(render)}
      {handled.map(render)}
    </div>
  );
}

/**
 * §18.13.3: the progress bits, one per reviewable unit, lit when the unit is
 * done; with groups, one segment per group (a gap between segments, the
 * group's title and progress on hover).
 */
function ProgressBits({ segments, done }: { segments: Array<{ key: string; title: string; units: NormalizedUnit[] }>; done: (unit: NormalizedUnit) => boolean }) {
  return (
    <div className={segments.length > 1 ? "rv-progress-bits rv-progress-segmented" : "rv-progress-bits"}>
      {segments.map((segment) => {
        const lit = segment.units.filter(done).length;
        return (
          <span className="rv-progress-segment" key={segment.key} style={{ flexGrow: segment.units.length }} title={segment.title ? `${segment.title} · 已看完 ${lit}/${segment.units.length}` : undefined}>
            {segment.units.map((unit) => (
              <i className={done(unit) ? "rv-done" : undefined} key={unit.unitId} />
            ))}
          </span>
        );
      })}
    </div>
  );
}

/**
 * One group (§15.1.3): the units in reading order, numbered, the tier and role
 * as tags. In the diff layout each unit lists its files (a click scrolls the
 * diff there), and the files no unit covers follow.
 */
function OrderedUnitList({
  content,
  current,
  decided,
  agent,
  depth,
  numbers,
  files,
}: {
  content: NormalizedReviewView;
  current: NormalizedUnit | null;
  decided: ReadonlySet<string>;
  agent: string;
  depth: Depth;
  numbers: Map<string, number>;
  files?: OrderedFiles;
}) {
  const fileLink = (file: DiffFile) => (
    <button className="rv-unit-file" key={file.fileId} onClick={() => scrollToElement(`rv-file-${file.fileId}`)} title={filePath(file)} type="button">
      <Icon name="file" />
      <code>{filePath(file).split("/").pop()}</code>
    </button>
  );
  return (
    <div className="rv-sidebar-body rv-ordered-units">
      {orderedUnits(content).map((unit) => (
        <div className="rv-ordered-unit" key={unit.unitId}>
          <UnitLink agent={agent} current={current} decided={decided} depth={depth} number={numbers.get(unit.unitId)} unit={unit} />
          {files ? <div className="rv-unit-files">{files.placed.filter((entry) => entry.unitId === unit.unitId).map((entry) => fileLink(entry.file))}</div> : null}
        </div>
      ))}
      {files && files.unassigned.length > 0 ? (
        <div className="rv-ordered-unit">
          <div className="rv-handled-title">未纳入单元的文件</div>
          <div className="rv-unit-files">{files.unassigned.map(fileLink)}</div>
        </div>
      ) : null}
    </div>
  );
}

/** What the hover card (§13.4.2) is about, and the row it sits beside. */
type FileTreeHover = { node: FileTreeNode; row: DOMRect; sidebarRight: number };

const FILE_TREE_HOVER_DELAY_MS = 300;

/**
 * §13.4: the file view's folder tree in GitLab's order (§13.4.1), drawn as in
 * §13.4.2 — one row per folder and file (two for a rename), indent guides, and
 * a hover card with the full path, the change, the line counts, 已看 and the
 * format / move counts.「生成」files are outside the count.
 */
export function FileTree({ diff, viewed, selectedFileId, fileHref = filesSearch }: { diff: DiffSnapshot; viewed: ReadonlySet<string>; selectedFileId: string | null; fileHref?: (fileId: string) => string }) {
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const [hover, setHover] = useState<FileTreeHover | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!hover) return;
    const hide = () => setHover(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide();
    };
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
      window.removeEventListener("keydown", onKey);
    };
  }, [hover]);
  const toggle = (path: string, open: boolean) =>
    setClosed((current) => {
      if (open !== current.has(path)) return current;
      const next = new Set(current);
      if (open) next.delete(path);
      else next.add(path);
      return next;
    });
  const show = (node: FileTreeNode, element: HTMLElement, delay: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      if (!element.isConnected) return;
      const sidebar = (element.closest(".rv-sidebar") ?? element.closest(".rv-file-tree"))?.getBoundingClientRect();
      const row = element.getBoundingClientRect();
      setHover({ node, row, sidebarRight: sidebar?.right ?? row.right });
    }, delay);
  };
  const hide = () => {
    window.clearTimeout(timer.current);
    setHover(null);
  };
  const hoverProps = (node: FileTreeNode) => ({
    onMouseEnter: (event: MouseEvent<HTMLElement>) => show(node, event.currentTarget, FILE_TREE_HOVER_DELAY_MS),
    onMouseLeave: hide,
    onFocus: (event: FocusEvent<HTMLElement>) => {
      if (event.currentTarget.matches(":focus-visible")) show(node, event.currentTarget, 0);
      else hide();
    },
    onBlur: hide,
  });
  const render = (node: FileTreeNode) =>
    node.kind === "dir" ? (
      <details className="rv-directory" key={`d:${node.path}`} onToggle={(event) => toggle(node.path, event.currentTarget.open)} open={!closed.has(node.path)}>
        <summary {...hoverProps(node)}>
          <Icon className="rv-tree-chevron" name="chevron" />
          <Icon className="rv-tree-folder" name="folder" />
          <EllipsisName kind="dir" name={node.name} />
          <span className="rv-tree-count">{node.fileCount}</span>
        </summary>
        <div className="rv-directory-files">{node.children.map(render)}</div>
      </details>
    ) : (
      <FileTreeLink entry={node.entry} href={fileHref(node.entry.file.fileId)} hoverProps={hoverProps(node)} key={node.entry.file.fileId} selected={node.entry.file.fileId === selectedFileId} />
    );
  return (
    <div className="rv-sidebar-body rv-file-tree">
      {fileTree(diff, viewed).map(render)}
      {hover ? <ReviewOverlay><FileTreeHoverCard hover={hover} /></ReviewOverlay> : null}
    </div>
  );
}

/** A name that, when cut, keeps its extension or its last folder (§13.4.2). */
function EllipsisName({ name, kind }: { name: string; kind: "file" | "dir" }) {
  const { head, tail } = splitForEllipsis(name, kind);
  return (
    <span className={kind === "dir" ? "rv-tree-name rv-tree-dir-name" : "rv-tree-name"} translate="no">
      <span className="rv-tree-name-head">{head}</span>
      {tail ? <span className="rv-tree-name-tail">{tail}</span> : null}
    </span>
  );
}

/** 已看 at a glance: a tick when done, else a ring filled to the share seen; the counts are in the hover card. */
function SeenRing({ seen, total }: { seen: number; total: number }) {
  if (total > 0 && seen >= total) {
    return (
      <span aria-label={`已看 ${seen}/${total}`} className="rv-tree-seen rv-done" role="img">
        <Icon name="check" />
      </span>
    );
  }
  const share = total > 0 ? seen / total : 0;
  return (
    <span aria-label={`已看 ${seen}/${total}`} className="rv-tree-seen" role="img">
      <svg aria-hidden="true" className="rv-icon" viewBox="0 0 20 20">
        <circle className="rv-ring-track" cx="10" cy="10" r="6.5" />
        {share > 0 ? <circle className="rv-ring-value" cx="10" cy="10" pathLength={1} r="6.5" strokeDasharray={`${share} 1`} transform="rotate(-90 10 10)" /> : null}
      </svg>
    </span>
  );
}

function FileTreeLink({
  entry,
  href,
  selected,
  hoverProps,
}: {
  entry: FileEntry;
  href: string;
  selected: boolean;
  hoverProps: Pick<HTMLAttributes<HTMLElement>, "onMouseEnter" | "onMouseLeave" | "onFocus" | "onBlur">;
}) {
  const { file } = entry;
  const previous = renamedFrom(file);
  const letter = file.generated ? null : CHANGE_LETTERS[file.change];
  const classes = ["rv-file-nav-item", `rv-change-${file.change}`, selected ? "rv-selected" : "", file.generated ? "rv-generated" : "", previous ? "rv-renamed" : ""].filter(Boolean).join(" ");
  return (
    <Link aria-current={selected ? "page" : undefined} className={classes} to={href} {...hoverProps}>
      <span className="rv-tree-file-line">
        <span className={`rv-tree-type rv-ext-${fileExtension(entry.name) || "none"}`}>
          <Icon name={fileTypeIcon(entry.name)} />
        </span>
        {letter ? (
          <span aria-label={CHANGE_LABELS[file.change]} className={`rv-tree-change rv-change-${file.change}`}>
            {letter}
          </span>
        ) : null}
        <EllipsisName kind="file" name={entry.name} />
        {file.generated ? <span className="rv-mini-badge">生成</span> : null}
        <span className="rv-tree-meta">
          {file.additions ? <span className="rv-tree-add">+{file.additions}</span> : null}
          {file.deletions ? <span className="rv-tree-del">−{file.deletions}</span> : null}
          {file.generated ? null : <SeenRing seen={entry.viewed.seen} total={entry.viewed.total} />}
        </span>
      </span>
      {previous ? (
        <del className="rv-tree-previous" translate="no">
          {previous}
        </del>
      ) : null}
    </Link>
  );
}

/** Where the card goes: right of the sidebar, level with the row, kept inside the viewport. */
export function placeFileTreeCard(
  hover: { row: { top: number; bottom: number }; sidebarRight: number },
  card: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number } {
  const margin = 8;
  const left = Math.max(margin, Math.min(hover.sidebarRight + 6, viewport.width - card.width - margin));
  const top = Math.max(margin, Math.min(hover.row.top, viewport.height - card.height - margin));
  return { left, top };
}

function FileTreeHoverCard({ hover }: { hover: FileTreeHover }) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const box = ref.current?.getBoundingClientRect();
    if (box) setPosition(placeFileTreeCard(hover, box, { width: window.innerWidth, height: window.innerHeight }));
  }, [hover]);
  const { node } = hover;
  const style = position ? { left: position.left, top: position.top } : { left: hover.sidebarRight + 6, top: hover.row.top, visibility: "hidden" as const };
  if (node.kind === "dir") {
    return (
      <div className="rv-tree-card" ref={ref} role="tooltip" style={style}>
        <div className="rv-tree-card-head">
          <strong>目录</strong>
          <span className="rv-faint">{node.fileCount} 个文件</span>
        </div>
        <span className="rv-tree-card-label">完整目录路径</span>
        <code className="rv-tree-card-path">{node.path}</code>
      </div>
    );
  }
  const { entry } = node;
  const { file } = entry;
  const trivia = triviaSummary(entry.trivia);
  const renamed = file.change === "renamed" && file.oldPath && file.newPath && file.oldPath !== file.newPath;
  return (
    <div className="rv-tree-card" ref={ref} role="tooltip" style={style}>
      <div className="rv-tree-card-head">
        <strong translate="no">{entry.name}</strong>
        <span className={`rv-tree-card-change rv-change-${file.change}`}>{file.generated ? "生成" : CHANGE_LABELS[file.change]}</span>
      </div>
      {renamed ? (
        <>
          <span className="rv-tree-card-label">路径变更</span>
          <del className="rv-tree-card-path">{file.oldPath}</del>
          <span className="rv-tree-card-arrow">→</span>
          <code className="rv-tree-card-path">{file.newPath}</code>
        </>
      ) : (
        <>
          <span className="rv-tree-card-label">完整路径</span>
          <code className="rv-tree-card-path">{entry.path}</code>
        </>
      )}
      <div className="rv-tree-card-facts">
        <span>增删行数</span>
        <span>
          <span className="rv-tree-add">+{file.additions}</span> <span className="rv-tree-del">−{file.deletions}</span>
        </span>
        <span>审阅进度</span>
        <span>{file.generated ? "生成文件 · 不计进度" : `已看 ${entry.viewed.seen}/${entry.viewed.total}`}</span>
      </div>
      {trivia ? (
        <div className="rv-tree-card-trivia">
          <span className="rv-tree-card-label">格式与移动</span>
          <span>{trivia}</span>
        </div>
      ) : null}
    </div>
  );
}

export function ReviewSidebar({
  view,
  content,
  diff,
  index,
  tab,
  current,
  home,
  homeHref,
  layout,
  numbers,
  orderedFiles,
  selectedFileId,
  decided,
  viewed,
  depth,
  pin = null,
  expanded,
  onToggleGroup,
  currentGroupId = null,
  filesOnly = null,
  versionSwitch = null,
  fileHref,
  profileFiltered,
}: {
  view: ReviewViewMeta;
  content: NormalizedReviewView;
  diff: DiffSnapshot;
  index: ReviewIndex;
  tab: "units" | "files";
  /** The unit page's unit; null in the file view and on the landing page. */
  current: NormalizedUnit | null;
  /** On the landing page: the overview (units layout) or the guide (diff layout). */
  home: boolean;
  homeHref: string;
  layout: ReviewLayout;
  numbers: Map<string, number>;
  /** The diff-first page's file order, listed under each unit. */
  orderedFiles?: OrderedFiles;
  selectedFileId: string | null;
  decided: ReadonlySet<string>;
  viewed: ReadonlySet<string>;
  depth: Depth;
  /** §18.10.1 the pinned / floating switch; null where the sidebar cannot float (narrow screens). */
  pin?: { floating: boolean; onToggle: () => void } | null;
  /** §18.13.3: the open groups, shared with the group graph. */
  expanded: ReadonlySet<string>;
  onToggleGroup: (groupId: string, open: boolean) => void;
  /** The group page's group. */
  currentGroupId?: string | null;
  /** §19.2: no units yet (or they failed); the「单元」tab leads to the generating / failed page. */
  filesOnly?: "generating" | "failed" | null;
  /** §19.3.1 the version switch, above the file list. */
  versionSwitch?: JSX.Element | null;
  /** §19.3: where a file of the list links to; a comparison keeps its `from` / `to`. */
  fileHref?: (fileId: string) => string;
  /** project-profile-design §2.2.10: the findings the profile filter held back; the section is absent without any. */
  profileFiltered?: ReviewViewProfileFiltered | undefined;
}) {
  // §18.13.4: units「已看完」(decided, or every non-generated hunk ticked), over every unit a person reads (§18.12.5).
  const progress = unitProgress(content.units, index, viewed, decided);
  const done = (unit: NormalizedUnit) => isUnitDone(unit, index, viewed, decided);
  const grouped = hasGroupLevel(content);
  const entries = grouped ? groupEntries(content, index, viewed, decided) : [];
  const segments = grouped
    ? entries.filter((entry) => !entry.handled).map((entry) => ({ key: entry.group.groupId, title: entry.group.title, units: entry.units.filter(isReviewable) }))
    : [{ key: "all", title: "", units: orderedUnits(content).filter(isReviewable) }];
  const hunkTotal = view.stats?.hunks ?? diff.files.reduce((sum, file) => sum + file.hunks.length, 0);
  const evidenceTotal = view.stats?.evidence ?? content.evidence.length;
  const generating = view.status === "GENERATING";
  const pendingLabel = (groupId: string) => pendingGroupLabel(groupId, view.progress, generating);
  return (
    <EntryUnits.Provider value={entryUnitIds(content)}>
      <aside aria-label="审查单元" className="rv-sidebar">
        <div className="rv-batch-head">
          <span>变更概览</span>
          {pin ? (
            <button
              aria-label={pin.floating ? "固定左栏" : "浮动左栏"}
              aria-pressed={!pin.floating}
              className="rv-sidebar-pin"
              onClick={pin.onToggle}
              {...tip(pin.floating ? "固定左栏（[）" : "浮动左栏：平时收起，鼠标移到窗口左边缘时滑出（[）")}
              type="button"
            >
              <Icon name="pin" />
            </button>
          ) : (
            <Icon name="layers" />
          )}
        </div>
        <h2 className="rv-batch-title">{content.batch.title}</h2>
        <details className="rv-batch-summary">
          <summary className="rv-expand-title">
            <Icon className="rv-chevron" name="chevron" />
            查看摘要
          </summary>
          <p>{content.batch.summary}</p>
        </details>
        <nav aria-label="列表类型" className="rv-segmented rv-sidebar-tabs">
          <Link aria-current={tab === "units" ? "page" : undefined} to={homeHref}>
            {filesOnly === "generating" ? (
              <>
                <span aria-hidden="true" className="rv-loading-ring" />
                单元 <span className="rv-faint">整理中…</span>
              </>
            ) : filesOnly === "failed" ? (
              <>
                单元 <span className="rv-faint">整理失败</span>
              </>
            ) : (
              <>
                单元 <span className="rv-faint">{realUnits(content.units).length}</span>
              </>
            )}
          </Link>
          <Link aria-current={tab === "files" ? "page" : undefined} to={filesSearch(selectedFileId)}>
            文件 <span className="rv-faint">{diff.files.length}</span>
          </Link>
        </nav>
        {tab === "units" ? (
          <>
            <div className="rv-decision-title">
              <span>审阅进度</span>
              <span className="rv-muted">
                {progress.seen}/{progress.total}
              </span>
            </div>
            <div aria-label={`${progress.seen} 个单元已看完，共 ${progress.total} 个`} role="img">
              <ProgressBits done={done} segments={segments} />
            </div>
            <Link aria-current={home ? "page" : undefined} className={home ? "rv-home-link rv-selected" : "rv-home-link"} to={homeHref}>
              <Icon name="bars" />
              {layout === "diff" ? "导读" : "总览"}
              <Icon className="rv-right" name="arrow" />
            </Link>
            <div className="rv-handled-title">阅读顺序</div>
            {grouped ? (
              <GroupedUnits
                agent={view.agent}
                current={current}
                currentGroupId={currentGroupId}
                decided={decided}
                depth={depth}
                entries={entries}
                expanded={expanded}
                numbers={numbers}
                onToggle={onToggleGroup}
                pendingLabel={pendingLabel}
                rollupOf={(units) => groupRollup(units, index, viewed, decided)}
              />
            ) : (
              <OrderedUnitList
                agent={view.agent}
                content={content}
                current={current}
                decided={decided}
                depth={depth}
                numbers={numbers}
                {...(layout === "diff" && home && orderedFiles ? { files: orderedFiles } : {})}
              />
            )}
          </>
        ) : (
          <>
            {versionSwitch}
            <FileTree diff={diff} selectedFileId={selectedFileId} viewed={viewed} {...(fileHref ? { fileHref } : {})} />
          </>
        )}
        <ProfileFilteredSection diff={diff} filtered={profileFiltered} />
        <div className="rv-sidebar-foot">
          <span>
            {hunkTotal} 个 hunk · {evidenceTotal} 条证据
          </span>
          <span title="视图生成时间">{formatTime(view.readyAt ?? view.createdAt, false)}</span>
        </div>
      </aside>
    </EntryUnits.Provider>
  );
}

export function StateSidebar({ kind, note }: { kind: "loading" | "empty"; note?: string }) {
  return (
    <aside aria-label="审查单元" className="rv-sidebar">
      <section className="rv-sidebar-state">
        <div className="rv-batch-head">变更概览</div>
        {note ? <p>{note}</p> : null}
        {kind === "loading" ? (
          <div aria-busy="true" aria-label="审查单元正在生成" className="rv-sidebar-loading">
            <div aria-hidden="true" className="rv-skeleton" style={{ width: "84%", height: 18 }} />
            <div aria-hidden="true" className="rv-skeleton" style={{ width: "64%" }} />
            <div aria-hidden="true" className="rv-skeleton rv-skeleton-tabs" style={{ height: 44 }} />
            {[0, 1, 2, 3].map((row) => (
              <div aria-hidden="true" className="rv-sidebar-skeleton-row" key={row}>
                <div className="rv-skeleton" style={{ width: "90%" }} />
                <div className="rv-skeleton" style={{ width: "72%" }} />
                <div className="rv-skeleton" style={{ width: "32%", height: 9 }} />
              </div>
            ))}
          </div>
        ) : note ? null : (
          <p>视图未生成，无单元可看。</p>
        )}
      </section>
    </aside>
  );
}
