/**
 * Pure derivations behind the MR review view page (`/reviews/:id`).
 *
 * Everything the page shows that is not a field copied straight from the
 * response is computed here, so it can be unit-tested without a DOM: unit
 * grouping and decision progress, which dock button is primary, the "N 行未改动"
 * bars, where evidence lands in the diff, and which buttons the capabilities
 * allow. Source of truth: docs/design/review-view-design.md §3, §5.2, §6, §7.
 *
 * Nothing here re-derives a server decision (tier, verdict, verification,
 * anchor): the page only renders the normalized view.
 */

import { hunkLines } from "@ci-agent/shared";
import type {
  ReviewViewFoldOverrides,
  AdoptedItem,
  DiffFile,
  DiffHunk,
  DiffLine,
  DiffSnapshot,
  IntentConflict,
  NormalizedReviewView,
  NormalizedUnit,
  ReviewViewFindingDiscussion,
  SelfAssessmentLevel,
  ReviewViewResponse,
  ReviewViewStatus,
  ReviewViewViewerState,
  SuggestionItem,
  VerifiedEvidence,
} from "@ci-agent/shared";

// ---------------------------------------------------------------------------
// Routing: ?unit=&depth=
// ---------------------------------------------------------------------------

export type Depth = "facts" | "briefed" | "explained" | "guided";

export const DEPTHS: ReadonlyArray<{ id: Depth; label: string }> = [
  { id: "facts", label: "事实" },
  { id: "briefed", label: "简述" },
  { id: "explained", label: "详解" },
  { id: "guided", label: "引导" },
];

export const DEFAULT_DEPTH: Depth = "explained";

export function resolveDepth(raw: string | null | undefined): Depth {
  return DEPTHS.some((depth) => depth.id === raw) ? (raw as Depth) : DEFAULT_DEPTH;
}

/**
 * The requested unit, else the first unit that needs a decision, else the first unit.
 * The fallbacks skip §17.1 placeholders (groups still being organized) while a real unit exists.
 */
export function resolveUnit(units: NormalizedUnit[], requested: string | null | undefined): NormalizedUnit | undefined {
  return (
    units.find((unit) => unit.unitId === requested) ??
    units.find((unit) => unit.selfAssessment?.level === "defect" && !unit.placeholder) ??
    units.find((unit) => isReviewable(unit)) ??
    units.find((unit) => !unit.placeholder) ??
    units[0]
  );
}

// ---------------------------------------------------------------------------
// Indexes over the diff and the evidence table
// ---------------------------------------------------------------------------

export interface HunkRef {
  file: DiffFile;
  hunk: DiffHunk;
}

export interface ReviewIndex {
  evidenceById: Map<string, VerifiedEvidence>;
  hunkById: Map<string, HunkRef>;
  /** Unit that owns each hunk (§4 V2: exactly one). */
  unitByHunkId: Map<string, NormalizedUnit>;
  /** Evidence cited anywhere in the view; V6.orphan keeps uncited non-gap evidence but it is never shown. */
  citedEvidenceIds: Set<string>;
}

export function indexReview(diff: DiffSnapshot, content: NormalizedReviewView): ReviewIndex {
  const hunkById = new Map<string, HunkRef>();
  for (const file of diff.files) {
    for (const hunk of file.hunks) {
      hunkById.set(hunk.hunkId, { file, hunk });
    }
  }
  const unitByHunkId = new Map<string, NormalizedUnit>();
  for (const unit of content.units) {
    for (const hunkId of unit.hunkIds) {
      if (!unitByHunkId.has(hunkId)) {
        unitByHunkId.set(hunkId, unit);
      }
    }
  }
  const citedEvidenceIds = new Set<string>();
  for (const unit of content.units) {
    for (const id of unitEvidenceIds(unit)) {
      citedEvidenceIds.add(id);
    }
  }
  return {
    evidenceById: new Map(content.evidence.map((evidence) => [evidence.id, evidence])),
    hunkById,
    unitByHunkId,
    citedEvidenceIds,
  };
}

/** Every evidence id a unit cites, in any depth, card, conflict or suggestion. */
export function unitEvidenceIds(unit: NormalizedUnit): string[] {
  const ids: string[] = [];
  for (const depth of DEPTHS) {
    for (const segment of unit.narrative[depth.id]) {
      if (segment.evidenceId) ids.push(segment.evidenceId);
    }
  }
  for (const item of unit.criteria?.items ?? []) ids.push(...item.evidenceIds);
  for (const item of unit.blastRadius) ids.push(...item.evidenceIds);
  for (const conflict of unit.conflicts) ids.push(...conflict.sides.map((side) => side.evidenceId));
  for (const item of unit.suggestion.items) ids.push(...item.evidenceIds);
  return [...new Set(ids)];
}

export function filePath(file: DiffFile): string {
  return file.newPath ?? file.oldPath ?? file.fileId;
}

// ---------------------------------------------------------------------------
// Sidebar: groups and decision progress
// ---------------------------------------------------------------------------

/**
 * §18.12.5「审阅进度 x/y」: every unit a person reads counts — every unit but
 * generated files and §17.1 placeholders, whatever the agent concluded and
 * whatever tier an old view gave it — and only ids that still name one.
 */
export function decisionProgress(units: NormalizedUnit[], decidedUnitIds: Iterable<string>): { decided: number; total: number } {
  const decided = new Set(decidedUnitIds);
  const reviewable = reviewableUnits(units);
  return { decided: reviewable.filter((unit) => decided.has(unit.unitId)).length, total: reviewable.length };
}

/** §18.12: a unit a person reads — not generated files, not a placeholder of a group still being organized. */
export function isReviewable(unit: NormalizedUnit): boolean {
  return unit.tier !== "static" && !unit.placeholder;
}

export function reviewableUnits(units: NormalizedUnit[]): NormalizedUnit[] {
  return units.filter(isReviewable);
}

/** §18.12.1 what a unit's tag shows: the agent's level, 未自评 (server units, old views) or 生成. */
export type AssessmentKey = SelfAssessmentLevel | "unassessed" | "generated";

export function assessmentOf(unit: NormalizedUnit): AssessmentKey {
  if (unit.tier === "static") return "generated";
  return unit.selfAssessment?.level ?? "unassessed";
}

/**
 * §18.12.5: units listed under「需要你决定」and whose side notes open by
 * default — the agent is unsure or sure of a problem; without a
 * self-assessment (old views, server units) the old `human` tier decides.
 */
export function needsAttention(unit: NormalizedUnit): boolean {
  const key = assessmentOf(unit);
  if (key === "defect" || key === "concern") return true;
  return key === "unassessed" && unit.tier === "human";
}

export interface SidebarFileEntry {
  file: DiffFile;
  /** Unit that owns the file's first hunk; absent for files without hunks (binary, pure rename). */
  owner?: NormalizedUnit;
}

export function sidebarFiles(diff: DiffSnapshot, index: ReviewIndex): SidebarFileEntry[] {
  return diff.files.map((file) => ({
    file,
    owner: file.hunks.map((hunk) => index.unitByHunkId.get(hunk.hunkId)).find(Boolean),
  }));
}

/**
 * §18.12.5: the eyebrow is the unit's place among the units a person reads;
 * generated files say they are outside the count. No tier wording: nothing
 * here may read as "skip this".
 */
export function unitEyebrow(unit: NormalizedUnit, units: NormalizedUnit[]): string {
  if (unit.tier === "static") return "生成文件 · 不计入进度";
  const reviewable = reviewableUnits(units);
  const position = reviewable.indexOf(unit);
  return position < 0 ? "审阅" : `审阅 · ${position + 1} / ${reviewable.length}`;
}

// ---------------------------------------------------------------------------
// Diff: grouping, unchanged-line bars, split pairs, viewed progress
// ---------------------------------------------------------------------------

export interface UnitFile {
  file: DiffFile;
  /** This unit's hunks in the file, in file order. */
  hunks: DiffHunk[];
}

/** The unit's hunks grouped by file, files in the order the unit first cites them. */
export function unitFiles(unit: NormalizedUnit, index: ReviewIndex): UnitFile[] {
  const byFile = new Map<string, UnitFile>();
  for (const hunkId of unit.hunkIds) {
    const ref = index.hunkById.get(hunkId);
    if (!ref) continue;
    const entry = byFile.get(ref.file.fileId) ?? { file: ref.file, hunks: [] };
    entry.hunks.push(ref.hunk);
    byFile.set(ref.file.fileId, entry);
  }
  for (const entry of byFile.values()) {
    const order = entry.file.hunks.map((hunk) => hunk.hunkId);
    entry.hunks.sort((a, b) => order.indexOf(a.hunkId) - order.indexOf(b.hunkId));
  }
  return [...byFile.values()];
}

export type FileSegment =
  /** `count` and `end` null: lines after the file's last hunk, how many unknown (§18.9.2). */
  | { kind: "unchanged"; count: number | null; start: number; end: number | null }
  | { kind: "other-unit"; hunkCount: number; firstHunkId: string }
  | { kind: "hunk"; hunk: DiffHunk };

/** A deleted file has only an old side; every other file is numbered on the new side. */
function sideOf(file: DiffFile): "old" | "new" {
  return file.change === "deleted" ? "old" : "new";
}

function hunkStart(hunk: DiffHunk, side: "old" | "new"): number {
  return side === "old" ? hunk.oldStart : hunk.newStart;
}

function hunkEnd(hunk: DiffHunk, side: "old" | "new"): number {
  return side === "old" ? hunk.oldStart + hunk.oldLines - 1 : hunk.newStart + hunk.newLines - 1;
}

/**
 * Lines after the file's last hunk: `newLineCount` minus the last hunk's end
 * (§7; `oldLineCount` for a deleted file). Null when the count is unknown.
 */
export function trailingUnchangedLines(file: DiffFile): number | null {
  const last = file.hunks[file.hunks.length - 1];
  const side = sideOf(file);
  const total = side === "old" ? file.oldLineCount : file.newLineCount;
  if (!last || total === null) return null;
  return Math.max(0, total - hunkEnd(last, side));
}

/**
 * What to draw for one file in a unit: the unit's hunks, "N 行未改动" bars for
 * the gaps between them, and a marker where hunks owned by another unit sit
 * (those lines changed, so they must not be counted as unchanged). A file
 * whose length is unknown still gets a trailing bar, of unknown size: §18.9
 * learns the length from its first read. Added files have no gaps.
 */
export function fileSegments(file: DiffFile, shownHunkIds: ReadonlySet<string>): FileSegment[] {
  const side = sideOf(file);
  const segments: FileSegment[] = [];
  let cursor = 1;
  let hidden: string[] = [];
  const flushHidden = () => {
    if (hidden.length > 0) {
      segments.push({ kind: "other-unit", hunkCount: hidden.length, firstHunkId: hidden[0]! });
      hidden = [];
    }
  };
  for (const hunk of file.hunks) {
    const start = hunkStart(hunk, side);
    const end = hunkEnd(hunk, side);
    if (!shownHunkIds.has(hunk.hunkId)) {
      hidden.push(hunk.hunkId);
      cursor = Math.max(cursor, end + 1);
      continue;
    }
    flushHidden();
    if (start > cursor) {
      segments.push({ kind: "unchanged", count: start - cursor, start: cursor, end: start - 1 });
    }
    segments.push({ kind: "hunk", hunk });
    cursor = Math.max(cursor, end + 1);
  }
  flushHidden();
  const trailing = trailingUnchangedLines(file);
  if (segments[segments.length - 1]?.kind === "hunk") {
    if (trailing && trailing > 0) {
      segments.push({ kind: "unchanged", count: trailing, start: cursor, end: cursor + trailing - 1 });
    } else if (trailing === null && file.change !== "added") {
      segments.push({ kind: "unchanged", count: null, start: cursor, end: null });
    }
  }
  return segments;
}

/** Side-by-side rows: context pairs with itself, a run of dels and adds pairs up by position. */
export function splitPairs(lines: DiffLine[]): Array<[DiffLine | undefined, DiffLine | undefined]> {
  const pairs: Array<[DiffLine | undefined, DiffLine | undefined]> = [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    if (line.kind === "context") {
      pairs.push([line, line]);
      i += 1;
      continue;
    }
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (i < lines.length && lines[i]!.kind !== "context") {
      const change = lines[i]!;
      (change.kind === "del" ? removed : added).push(change);
      i += 1;
    }
    for (let p = 0; p < Math.max(removed.length, added.length); p += 1) {
      pairs.push([removed[p], added[p]]);
    }
  }
  return pairs;
}

/** Hunks that count towards "N/M 已看": generated files never do (§5.1, §7). */
export function viewableHunkIds(unit: NormalizedUnit, index: ReviewIndex): string[] {
  return unit.hunkIds.filter((hunkId) => {
    const ref = index.hunkById.get(hunkId);
    return ref !== undefined && !ref.file.generated;
  });
}

export function viewedProgress(unit: NormalizedUnit, index: ReviewIndex, viewed: ReadonlySet<string>): { seen: number; total: number } {
  const ids = viewableHunkIds(unit, index);
  return { seen: ids.filter((id) => viewed.has(id)).length, total: ids.length };
}

export function fileViewedState(hunks: DiffHunk[], viewed: ReadonlySet<string>): "all" | "some" | "none" {
  const seen = hunks.filter((hunk) => viewed.has(hunk.hunkId)).length;
  return seen === 0 ? "none" : seen === hunks.length ? "all" : "some";
}

// ---------------------------------------------------------------------------
// Diff annotations: evidence anchors and conflicts
// ---------------------------------------------------------------------------

export type Annotation =
  | { kind: "evidence"; evidence: VerifiedEvidence }
  | { kind: "conflict"; conflict: IntentConflict };

/**
 * Right-hand annotations for one hunk, keyed by new-side line.
 *
 * Evidence lands where the server put its `anchor` (§3.4: source / graph by
 * rule, doc / gap from a V7-checked `at`); evidence without an anchor stays
 * unit-level and never appears here. Uncited evidence is not shown at all
 * (V6.orphan). Conflicts land on their anchor line when it is in this hunk.
 */
export function hunkAnnotations(
  hunk: DiffHunk,
  file: DiffFile,
  unit: NormalizedUnit,
  content: NormalizedReviewView,
  index: ReviewIndex,
): Map<number, Annotation[]> {
  const notes = new Map<number, Annotation[]>();
  const newLines = new Set(hunkLines(hunk).map((line) => line.newLine).filter((line): line is number => line !== undefined));
  const put = (line: number, annotation: Annotation) => {
    if (!newLines.has(line)) return;
    const list = notes.get(line) ?? [];
    list.push(annotation);
    notes.set(line, list);
  };
  for (const evidence of content.evidence) {
    if (evidence.anchor?.hunkId === hunk.hunkId && index.citedEvidenceIds.has(evidence.id)) {
      put(evidence.anchor.newLine, { kind: "evidence", evidence });
    }
  }
  for (const conflict of unit.conflicts) {
    if (conflict.anchor.path === file.newPath) {
      put(conflict.anchor.line, { kind: "conflict", conflict });
    }
  }
  return notes;
}

export function conflictLines(unit: NormalizedUnit, file: DiffFile): Set<number> {
  return new Set(unit.conflicts.filter((conflict) => conflict.anchor.path === file.newPath).map((conflict) => conflict.anchor.line));
}

/** Short text next to an annotation icon in the diff gutter. */
export function annotationLabel(evidence: VerifiedEvidence): string {
  switch (evidence.kind) {
    case "source":
      return "Source";
    case "doc":
      return "Doc";
    case "graph":
      return `Graph ${evidence.callers.length} callers`;
    case "gap":
      return "Gap";
    case "run":
      return evidence.run?.test ? `Run ${RUN_STATUS_NAMES[evidence.run.test.status]}` : "Run";
    default:
      return evidence.label;
  }
}

// ---------------------------------------------------------------------------
// Dock, adopt panel and other capability-driven controls
// ---------------------------------------------------------------------------

export type PrimaryAction = "approve" | "adopt";

/** §7: the primary dock button follows the unit's verdict. */
export function primaryAction(unit: NormalizedUnit): PrimaryAction {
  return unit.suggestion.verdict === "approve" ? "approve" : "adopt";
}

export function hasSuggestionItems(content: NormalizedReviewView | undefined): boolean {
  return Boolean(content?.units.some((unit) => unit.suggestion.verdict !== "approve" && unit.suggestion.items.length > 0));
}

/**
 * §18.1: approve / batch adopt are deferred — the view is a review aid, not a
 * place to adopt suggestions. While false the console hides the dock's
 * approve / adopt buttons, the suggestion card's 采纳 button and the adopt
 * panel instead of showing them disabled as 即将开放.
 */
export const REVIEW_VIEW_ACTIONS_UI = false;

export interface ControlState {
  enabled: boolean;
  /** Why it is disabled, when there is something to say. */
  reason?: string;
}

export interface DockState {
  primary: PrimaryAction;
  approve: ControlState;
  /** Opens the batch-adopt panel; submitting is gated separately by `adoptSubmitState`. */
  openAdopt: ControlState;
  /** Shown under the dock when every action is blocked for one reason. */
  blockedReason?: string;
}

const STALE_REASON = "视图对应的提交已过期，不能执行审查动作";
const READ_ONLY_REASON = "MR 已结束，此视图只读";

/**
 * Whether approve / adopt are usable is read off `capabilities` alone; the
 * response's status and `readOnly` only pick the wording of the reason.
 * The adopt panel itself can be opened on any READY view that has items, so
 * suggestions can be reviewed and edited before P3 ships the submit endpoint.
 */
export function dockState(response: ReviewViewResponse, unit: NormalizedUnit): DockState {
  const { capabilities, readOnly, view } = response;
  const blockedReason = readOnly ? READ_ONLY_REASON : view.status === "SUPERSEDED" ? STALE_REASON : undefined;
  const openable = !readOnly && view.status === "READY" && hasSuggestionItems(response.content);
  return {
    primary: primaryAction(unit),
    approve: capabilities.approve ? { enabled: true } : { enabled: false, reason: blockedReason ?? "需要 GitLab 写权限" },
    openAdopt: openable ? { enabled: true } : { enabled: false, reason: blockedReason ?? "没有可采纳的建议" },
    blockedReason,
  };
}

export function adoptSubmitState(response: ReviewViewResponse, selectedCount: number): ControlState {
  if (!response.capabilities.adopt) {
    if (response.readOnly) return { enabled: false, reason: READ_ONLY_REASON };
    if (response.view.status === "SUPERSEDED") return { enabled: false, reason: STALE_REASON };
    return { enabled: false, reason: "即将开放" };
  }
  if (selectedCount === 0) {
    return { enabled: false, reason: "至少选择一条建议" };
  }
  return { enabled: true };
}

export function regenerateState(response: ReviewViewResponse): ControlState {
  if (response.capabilities.regenerate) return { enabled: true };
  if (response.readOnly) return { enabled: false, reason: "MR 已结束，不能重新生成" };
  return { enabled: false, reason: "需要 Developer 权限，且视图状态为失败、就绪或已过期" };
}

/** P1 keeps "已看" in localStorage; it is frozen once the view is read-only. */
export function viewedEditable(response: ReviewViewResponse): boolean {
  return !response.readOnly;
}

// ---------------------------------------------------------------------------
// Batch adoption (§6.3)
// ---------------------------------------------------------------------------

export interface AdoptGroup {
  unit: NormalizedUnit;
  items: SuggestionItem[];
}

/** Every unit whose verdict is not approve and that has items. */
export function adoptGroups(units: NormalizedUnit[]): AdoptGroup[] {
  return units
    .filter((unit) => unit.suggestion.verdict !== "approve" && unit.suggestion.items.length > 0)
    .map((unit) => ({ unit, items: unit.suggestion.items }));
}

export interface AdoptDraft {
  itemId: string;
  unitId: string;
  original: string;
  text: string;
  selected: boolean;
}

export const ADOPT_ITEM_MAX = 500;

/** Default: everything selected, text as the agent wrote it. */
export function initialDrafts(units: NormalizedUnit[]): AdoptDraft[] {
  return adoptGroups(units).flatMap(({ unit, items }) =>
    items.map((item) => ({ itemId: item.itemId, unitId: unit.unitId, original: item.text, text: item.text, selected: true })),
  );
}

/** A blank item counts as unselected (§6.3). */
export function isDraftSelected(draft: AdoptDraft): boolean {
  return draft.selected && draft.text.trim().length > 0;
}

export function adoptPayload(drafts: AdoptDraft[], summary: string): { items: AdoptedItem[]; summary?: string } {
  const items = drafts.filter(isDraftSelected).map((draft) => ({ itemId: draft.itemId, text: draft.text.trim() }));
  const trimmed = summary.trim();
  return trimmed ? { items, summary: trimmed } : { items };
}

export function findingLinks(item: SuggestionItem, discussions: ReviewViewFindingDiscussion[] | undefined): ReviewViewFindingDiscussion[] {
  if (!discussions) return [];
  return item.findingIndexes
    .map((findingIndex) => discussions.find((discussion) => discussion.findingIndex === findingIndex))
    .filter((discussion): discussion is ReviewViewFindingDiscussion => discussion !== undefined);
}

// ---------------------------------------------------------------------------
// Banners
// ---------------------------------------------------------------------------

export type StaleBanner =
  | { kind: "generating" }
  | { kind: "ready"; id: string }
  | { kind: "files"; id: string }
  /** §20.6: the newer head waits for its first open; opening it starts it. */
  | { kind: "deferred"; id: string };

/**
 * A newer view of the same lifecycle exists. While it is generating this view
 * stays usable; once it is READY this one is SUPERSEDED (§5.2).
 */
export function staleBanner(response: ReviewViewResponse): StaleBanner | null {
  const { newer } = response;
  if (!newer || newer.id === response.view.id) return null;
  if (newer.status === "READY") return { kind: "ready", id: newer.id };
  // §19.2: the newer view's diff is out; its file view opens before its units.
  if (newer.status === "GENERATING") return newer.files ? { kind: "files", id: newer.id } : { kind: "generating" };
  if (newer.status === "DEFERRED") return { kind: "deferred", id: newer.id };
  return response.view.status === "SUPERSEDED" ? { kind: "generating" } : null;
}

/**
 * §20.6: where the 「打开最新版本」 of a page with no content points. A version
 * superseded before it was ever generated points at the newest one whatever
 * its state — queued, failed, or still waiting for its first open; a
 * generated one only at a ready newer view.
 */
export function noContentNewerId(data: ReviewViewResponse, banner: StaleBanner | null): string | undefined {
  const newer = data.newer && data.newer.id !== data.view.id ? data.newer : undefined;
  if (!data.view.viewTaskId) return newer?.id;
  return banner && "id" in banner && banner.kind === "ready" ? banner.id : undefined;
}

export interface ClosedBanner {
  verb: "合并" | "关闭";
  closedAt: string | null;
  expiresAt: string | null;
}

/**
 * §20.6: who started this generation, in the reader's words — 「由你的这次打开触发」
 * or 「<name> 打开时开始生成」; null when it was not started by an open.
 */
export function openTriggerText(response: ReviewViewResponse): string | null {
  const info = response.generationInfo;
  if (info?.trigger !== "open") return null;
  const by = info.triggeredBy;
  if (by && response.currentUser && by.username === response.currentUser.username) return "由你的这次打开触发";
  return by ? `${by.name ?? by.username} 打开时开始生成` : "有人打开链接时开始生成";
}

/** §20.6.1: 「预计 3–6 分钟」, or 「比预计慢，仍在整理中」 once past the upper end. */
export function estimateText(response: ReviewViewResponse, now: number): string | null {
  const estimate = response.generationInfo?.estimate;
  if (!estimate) return null;
  const startedAt = response.generationInfo?.startedAt;
  const elapsed = startedAt ? Math.max(0, (now - new Date(startedAt).getTime()) / 1_000) : 0;
  if (elapsed > estimate.highSeconds) return "比预计慢，仍在整理中";
  const minutes = (seconds: number) => Math.max(1, Math.round(seconds / 60));
  const low = minutes(Math.max(0, estimate.lowSeconds - elapsed));
  const high = Math.max(low, minutes(estimate.highSeconds - elapsed));
  return `${startedAt ? "预计还需" : "预计"} ${low === high ? low : `${low}–${high}`} 分钟`;
}

/** 「已用 1:42」 from the view task's start. */
export function elapsedText(startedAt: string | undefined, now: number): string | null {
  if (!startedAt) return null;
  const seconds = Math.max(0, Math.floor((now - new Date(startedAt).getTime()) / 1_000));
  return `已用 ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function closedBanner(response: ReviewViewResponse): ClosedBanner | null {
  if (!response.readOnly) return null;
  return {
    verb: response.mergeRequest.state === "merged" ? "合并" : "关闭",
    closedAt: response.view.closedAt,
    expiresAt: response.expiresAt ?? null,
  };
}

// ---------------------------------------------------------------------------
// Links derived from the MR web URL
// ---------------------------------------------------------------------------

/** `https://host/group/project/-/merge_requests/12` → `https://host/group/project`. */
export function projectWebUrl(mergeRequestWebUrl: string): string {
  return mergeRequestWebUrl.split("/-/merge_requests/")[0] ?? mergeRequestWebUrl;
}

export function projectPathOf(mergeRequestWebUrl: string): string {
  try {
    return new URL(projectWebUrl(mergeRequestWebUrl)).pathname.replace(/^\/+/, "");
  } catch {
    return "";
  }
}

export function blobUrl(projectUrl: string, headSha: string, path: string, line?: number): string {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return `${projectUrl}/-/blob/${headSha}/${encoded}${line ? `#L${line}` : ""}`;
}

/**
 * Where a file header links to. A deleted file no longer exists at headSha, so
 * it links to its old path at baseSha instead of a GitLab 404.
 */
export function fileSourceUrl(projectUrl: string, file: DiffFile, baseSha: string, headSha: string): string {
  if (file.change === "deleted" && file.oldPath) {
    return blobUrl(projectUrl, baseSha, file.oldPath);
  }
  return blobUrl(projectUrl, headSha, filePath(file));
}

export function evidenceSourceUrl(
  evidence: VerifiedEvidence,
  projectUrl: string,
  headSha: string,
  discussions: ReviewViewFindingDiscussion[] | undefined,
): string | null {
  switch (evidence.kind) {
    case "ticket":
      return `${projectUrl}/-/issues/${evidence.issueIid}`;
    case "history":
      return `${projectUrl}/-/commit/${evidence.commitSha}`;
    case "finding":
      return discussions?.find((discussion) => discussion.findingIndex === evidence.findingIndex)?.noteUrl ?? null;
    case "source":
      return blobUrl(projectUrl, headSha, evidence.path, evidence.startLine);
    case "doc":
      return blobUrl(projectUrl, headSha, evidence.path, evidence.at?.line);
    case "run": {
      // §18.4.7: the job page; a screenshot-only run opens the screenshot.
      if (evidence.run?.test?.jobWebUrl) return evidence.run.test.jobWebUrl;
      if (!evidence.browser && evidence.run?.test?.pipelineWebUrl) return evidence.run.test.pipelineWebUrl;
      const shot = runScreenshotUrl(evidence);
      return shot ?? null;
    }
    case "graph":
    case "gap":
      return null;
  }
}

/** §18.4.7 status words; the badge never relies on colour alone. */
export const RUN_STATUS_NAMES = { passed: "通过", failed: "失败", skipped: "跳过", error: "出错" } as const;

/** §18.4.5: a run's screenshot through the task page's own browser-artifact route (Reporter access). */
export function runScreenshotUrl(evidence: VerifiedEvidence): string | undefined {
  if (evidence.kind !== "run" || !evidence.browser || !evidence.run?.browser?.screenshotPath) return undefined;
  return browserArtifactFileUrl(evidence.browser.taskId, evidence.run.browser.screenshotPath);
}

/** The recording, jumped to this step through a media fragment. */
export function runVideoUrl(evidence: VerifiedEvidence): string | undefined {
  if (evidence.kind !== "run" || !evidence.browser || !evidence.run?.browser?.videoPath) return undefined;
  const url = browserArtifactFileUrl(evidence.browser.taskId, evidence.run.browser.videoPath);
  const at = evidence.run.browser.videoTimeMs;
  return at !== undefined && at > 0 ? `${url}#t=${(at / 1000).toFixed(1)}` : url;
}

export function browserArtifactFileUrl(taskId: string, relativePath: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/browser-artifacts/file?${new URLSearchParams({ path: relativePath }).toString()}`;
}

/** `m:ss`, for 「看录像（从 0:12 开始）」. */
export function formatVideoTime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Test duration: 412 毫秒 / 8.2 秒. */
export function formatRunDuration(ms: number): string {
  return ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`;
}

export function taskUrl(taskId: string): string {
  return `/tasks?task=${encodeURIComponent(taskId)}`;
}

// ---------------------------------------------------------------------------
// "已看" persistence (P1: localStorage only, §6.2)
// ---------------------------------------------------------------------------

export function viewerStorageKey(viewId: string): string {
  return `ci-agent.review-view.${viewId}.viewer`;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function foldOverrides(value: unknown): ReviewViewFoldOverrides {
  const fold: ReviewViewFoldOverrides = {};
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, state] of Object.entries(value)) {
      if (state === "open" || state === "closed") fold[key] = state;
    }
  }
  return fold;
}

/**
 * The viewer state the page starts from. Signed in (`preferSeed`), the
 * server's copy is the one shared across browsers and wins when there is
 * one; otherwise this browser's copy wins and the server's only seeds a
 * browser that has none.
 */
export function readViewerState(storage: StorageLike | undefined, viewId: string, seed?: ReviewViewViewerState, preferSeed = false): ReviewViewViewerState {
  const fallback = {
    viewedHunkIds: seed?.viewedHunkIds ?? [],
    decidedUnitIds: seed?.decidedUnitIds ?? [],
    fold: foldOverrides(seed?.fold),
    ...(seed?.seenLines && Object.keys(seed.seenLines).length > 0 ? { seenLines: seenLinesOf(seed.seenLines) } : {}),
    // §19.5.1: what the server carried from an earlier version is the server's to say.
    ...(seed?.carry ? { carry: seed.carry } : {}),
  };
  if (preferSeed && seed) return fallback;
  try {
    const raw = storage?.getItem(viewerStorageKey(viewId));
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<ReviewViewViewerState>;
    const seenLines = seenLinesOf(parsed.seenLines);
    return {
      viewedHunkIds: stringArray(parsed.viewedHunkIds),
      decidedUnitIds: stringArray(parsed.decidedUnitIds),
      fold: foldOverrides(parsed.fold),
      ...(Object.keys(seenLines).length > 0 ? { seenLines } : {}),
      ...(seed?.carry ? { carry: seed.carry } : {}),
    };
  } catch {
    return fallback;
  }
}

/** §19.3.4 `seenLines` as stored: hunk id → non-negative integer indexes; anything else dropped. */
function seenLinesOf(value: unknown): Record<string, number[]> {
  const seen: Record<string, number[]> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return seen;
  for (const [hunkId, indexes] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(indexes)) continue;
    const kept = indexes.filter((index): index is number => Number.isSafeInteger(index) && (index as number) >= 0);
    if (kept.length > 0) seen[hunkId] = kept;
  }
  return seen;
}

export function writeViewerState(storage: StorageLike | undefined, viewId: string, state: ReviewViewViewerState): void {
  try {
    storage?.setItem(viewerStorageKey(viewId), JSON.stringify(state));
  } catch {
    // Private mode or a full quota: "已看" simply does not persist.
  }
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export function formatTime(iso: string | null | undefined, withTime: boolean): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    ...(withTime ? { hour: "2-digit", minute: "2-digit", hour12: false } : {}),
  }).format(date);
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

export function shortId(id: string | null | undefined): string {
  return id ? id.slice(0, 8) : "—";
}

const STATUS_LABELS: Record<ReviewViewStatus, string> = {
  GENERATING: "生成中",
  READY: "就绪",
  FAILED: "生成失败",
  SKIPPED: "未生成",
  SUPERSEDED: "已过期",
  CLOSED: "只读",
  EXPIRED: "已过期删除",
  DEFERRED: "打开时生成",
};

/** The status suffix on the task detail entry: "审查视图 · 就绪". */
export function reviewViewStatusLabel(status: ReviewViewStatus): string {
  return STATUS_LABELS[status] ?? status;
}

/**
 * Review tasks whose MR may have a review view. Keyed on the trigger, not on
 * `task.command`: only a `/review` slash command carries a command, while the
 * automatic reviews (assigned / updated), which are the ones that generate
 * views, have none — gating on the command hid the entry from all of them.
 */
const REVIEW_VIEW_ENTRY_TRIGGERS: ReadonlySet<string> = new Set([
  "MR_ASSIGNED_REVIEW",
  "MR_UPDATED_REVIEW",
  "SLASH_REVIEW",
  "MR_REVIEW_VIEW",
]);

export function hasReviewViewEntry(task: { trigger: string; mergeRequest?: unknown }): boolean {
  return Boolean(task.mergeRequest) && REVIEW_VIEW_ENTRY_TRIGGERS.has(task.trigger);
}
