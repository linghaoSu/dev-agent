/**
 * Pure derivations for v4 navigation (docs/design/review-view-design.md
 * §13.2, §13.4, §13.6): the「分组 → 单元」sidebar, the file view's file list,
 * the shared "已看" state at file level, and the `?view=files&file=` route.
 *
 * "已看" stays one set of hunk ids (`viewedHunkIds`, localStorage) for both
 * pages: the file view toggles every viewable hunk of a file, the unit page
 * only the unit's hunks in it. Generated files never count (§5.1, §7).
 */

import type {
  DiffFile,
  DiffHunk,
  DiffSnapshot,
  NormalizedReviewView,
  NormalizedUnit,
  ReviewGroup,
  ReviewViewProgress,
  ReviewViewProgressGroup,
} from "@ci-agent/shared";

import { filePath, viewableHunkIds, type ReviewIndex } from "./model.ts";
import { partialMoveLines } from "./trivia.ts";

// ---------------------------------------------------------------------------
// Route: ?view=files&file=f3&hunk=f3.h2
// ---------------------------------------------------------------------------

/**
 * `home` (§15.1.3): no unit and no file view asked for — the overview page in
 * the units layout, the guide plus the reading-ordered diff in the diff layout.
 */
export type ReviewRoute =
  | { view: "home" }
  | { view: "units"; unitId: string }
  /** §18.13.5 the group page, `?group=g3`; `?unit=` wins when both are given. */
  | { view: "group"; groupId: string }
  | { view: "files"; fileId: string | null; hunkId: string | null }
  /** §18.5 ④ the route and permission table, `?view=routes` (`&key=` opens a permission key, `&tab=http`). */
  | { view: "routes" };

export function resolveRoute(params: URLSearchParams): ReviewRoute {
  if (params.get("view") === "routes") return { view: "routes" };
  if (params.get("view") === "files") {
    return { view: "files", fileId: params.get("file"), hunkId: params.get("hunk") };
  }
  const unitId = params.get("unit");
  if (unitId) return { view: "units", unitId };
  const groupId = params.get("group");
  return groupId ? { view: "group", groupId } : { view: "home" };
}

/** §18.13.5 the group page's search. */
export function groupSearch(groupId: string, depth?: string | null): string {
  const params = new URLSearchParams({ group: groupId });
  if (depth) params.set("depth", depth);
  return `?${params.toString()}`;
}

/** The landing page's search: the layout is kept only when it overrides the view's own. */
export function homeSearch(layout: string, defaultLayout: string): string {
  return layout === defaultLayout ? "?" : `?layout=${encodeURIComponent(layout)}`;
}

/** §18.5 ④ the route table's search; `key` opens that permission key's drawer. */
export function routesSearch(options: { key?: string; depth?: string } = {}): string {
  const params = new URLSearchParams({ view: "routes" });
  if (options.key) params.set("key", options.key);
  if (options.depth) params.set("depth", options.depth);
  return `?${params.toString()}`;
}

export function filesSearch(fileId?: string | null, hunkId?: string | null): string {
  const params = new URLSearchParams({ view: "files" });
  if (fileId) params.set("file", fileId);
  if (hunkId) params.set("hunk", hunkId);
  return `?${params.toString()}`;
}

export function unitSearch(unitId: string, depth: string, hunkId?: string | null): string {
  const params = new URLSearchParams({ unit: unitId, depth });
  if (hunkId) params.set("hunk", hunkId);
  return `?${params.toString()}`;
}

// ---------------------------------------------------------------------------
// Viewed state
// ---------------------------------------------------------------------------

export interface Progress {
  seen: number;
  total: number;
}

export function progressOf(ids: readonly string[], viewed: ReadonlySet<string>): Progress {
  return { seen: ids.filter((id) => viewed.has(id)).length, total: ids.length };
}

export function isComplete(progress: Progress): boolean {
  return progress.total > 0 && progress.seen === progress.total;
}

/** The hunks that count towards "已看" in a file: all of them, unless the file is generated. */
export function fileViewableHunkIds(file: DiffFile): string[] {
  return file.generated ? [] : file.hunks.map((hunk) => hunk.hunkId);
}

/** What ticking a file's box marks: the whole file in the file view, the unit's own hunks on a unit page. */
export function fileToggleIds(file: DiffFile, shownHunks: readonly DiffHunk[] | "all"): string[] {
  if (file.generated) return [];
  return shownHunks === "all" ? fileViewableHunkIds(file) : shownHunks.map((hunk) => hunk.hunkId);
}

/** The next viewed set after (un)ticking `ids`; unrelated ids are kept as they are. */
export function applyViewed(viewed: Iterable<string>, ids: readonly string[], seen: boolean): string[] {
  const next = new Set(viewed);
  for (const id of ids) {
    if (seen) next.add(id);
    else next.delete(id);
  }
  return [...next];
}

// ---------------------------------------------------------------------------
// Sidebar: groups → units
// ---------------------------------------------------------------------------

export interface GroupEntry {
  group: ReviewGroup;
  units: NormalizedUnit[];
  /** Human units of the group not decided yet:「需要你决定 n」. */
  pending: number;
  viewed: Progress;
  /** Only generated / static units: listed under「已由 agent 和工具处理」. */
  handled: boolean;
  /**
   * §17.1: the group is not organized yet (`pending`); its one placeholder unit.
   * The sidebar shows such a group as a single row, not as a list of units.
   */
  placeholder?: NormalizedUnit;
}

/** §13.2: the group level is hidden when the view has a single group. */
export function hasGroupLevel(content: NormalizedReviewView): boolean {
  return (content.groups?.length ?? 0) > 1;
}

/**
 * Every group with its units in the agent's order. Units no group names
 * (a malformed stored view) end up in a trailing「其他单元」group so the
 * sidebar never loses one.
 */
export function groupEntries(
  content: NormalizedReviewView,
  index: ReviewIndex,
  viewed: ReadonlySet<string>,
  decided: ReadonlySet<string>,
): GroupEntry[] {
  const byId = new Map(content.units.map((unit) => [unit.unitId, unit]));
  const placed = new Set<string>();
  const entries: GroupEntry[] = [];
  const entryOf = (group: ReviewGroup, units: NormalizedUnit[]): GroupEntry => {
    const ids = units.flatMap((unit) => viewableHunkIds(unit, index));
    const placeholder = group.status === "pending" || units.some((unit) => unit.placeholder) ? units.find((unit) => unit.placeholder) : undefined;
    return {
      group,
      units,
      // §18.12.5「未决定 N」: every unit a person reads, not only the old `human` tier.
      pending: units.filter((unit) => unit.tier !== "static" && !unit.placeholder && !decided.has(unit.unitId)).length,
      viewed: progressOf(ids, viewed),
      handled: units.length > 0 && units.every((unit) => unit.tier === "static"),
      ...(placeholder ? { placeholder } : {}),
    };
  };
  for (const group of content.groups ?? []) {
    const units = group.unitIds.map((id) => byId.get(id)).filter((unit): unit is NormalizedUnit => unit !== undefined && !placed.has(unit.unitId));
    units.forEach((unit) => placed.add(unit.unitId));
    entries.push(entryOf(group, units));
  }
  const rest = content.units.filter((unit) => !placed.has(unit.unitId));
  if (rest.length > 0) {
    entries.push(
      entryOf(
        {
          groupId: "_rest",
          title: "其他单元",
          summary: "",
          unitIds: rest.map((unit) => unit.unitId),
          hunkCount: rest.reduce((sum, unit) => sum + unit.hunkCount, 0),
          status: "ok",
          synthetic: true,
        },
        rest,
      ),
    );
  }
  return entries;
}

export function groupOfUnit(entries: readonly GroupEntry[], unitId: string): GroupEntry | undefined {
  return entries.find((entry) => entry.units.some((unit) => unit.unitId === unitId));
}

// ---------------------------------------------------------------------------
// File view: file list and progress
// ---------------------------------------------------------------------------

export interface TriviaCounts {
  whitespace: number;
  format: number;
  moved: number;
  wrap: number;
}

export interface FileEntry {
  file: DiffFile;
  path: string;
  /** The last path segment, shown in the directory tree. */
  name: string;
  viewed: Progress;
  done: boolean;
  trivia: TriviaCounts;
}

/**
 * A folder of the file view's tree (§13.4). Like GitLab's file browser, a
 * folder whose only child is a folder is shown as one row (`src/server/links`).
 */
export interface DirectoryNode {
  kind: "dir";
  /** The full path of the (last) folder, the key for its open / closed state. */
  path: string;
  /** What the row shows: the folder name, or the joined names of a single-child chain. */
  name: string;
  /** Files under it at any depth. */
  fileCount: number;
  children: FileTreeNode[];
}

export interface FileNode {
  kind: "file";
  entry: FileEntry;
}

export type FileTreeNode = DirectoryNode | FileNode;

/** Per kind, hunks of the file; `moved` also counts hunks with only some lines moved, as `summarizeDiffTrivia` does. */
export function triviaCounts(file: DiffFile): TriviaCounts {
  const counts: TriviaCounts = { whitespace: 0, format: 0, moved: 0, wrap: 0 };
  for (const hunk of file.hunks) {
    if (hunk.trivia === "whitespace" || hunk.trivia === "format" || hunk.trivia === "wrap") counts[hunk.trivia] += 1;
    else if (hunk.trivia === "moved" || partialMoveLines(hunk) > 0) counts.moved += 1;
  }
  return counts;
}

/** "3 处仅缩进 · 1 处格式调整"; empty when the file has none. */
export function triviaSummary(counts: TriviaCounts): string {
  return [
    counts.whitespace ? `${counts.whitespace} 处仅缩进` : "",
    counts.format ? `${counts.format} 处格式调整` : "",
    counts.moved ? `${counts.moved} 处移动` : "",
    counts.wrap ? `${counts.wrap} 处外层包裹` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function fileEntry(file: DiffFile, viewed: ReadonlySet<string>): FileEntry {
  const path = filePath(file);
  const progress = progressOf(fileViewableHunkIds(file), viewed);
  return {
    file,
    path,
    name: path.split("/").pop() ?? path,
    viewed: progress,
    done: isComplete(progress),
    trivia: triviaCounts(file),
  };
}

/**
 * GitLab's diff file order (§13.4.1), as `Gitlab::Diff::FileCollectionSorter`
 * sorts an MR's「Changes」: path segment by segment, a folder before the files
 * next to it, names compared by code point (UTF-8 byte order, so case-sensitive
 * and `10` before `9`). The key is the new path, the old one for a deletion.
 */
export function compareGitLabPaths(left: string, right: string): number {
  const a = left.split("/");
  const b = right.split("/");
  for (let index = 0; ; index += 1) {
    const aIsFile = index === a.length - 1;
    const bIsFile = index === b.length - 1;
    if (aIsFile !== bIsFile) return aIsFile ? 1 : -1;
    const order = compareCodePoints(a[index]!, b[index]!);
    if (order !== 0 || aIsFile) return order;
  }
}

/** Code-point order, which is UTF-8 byte order — what Ruby's `String#<=>` compares. */
function compareCodePoints(left: string, right: string): number {
  const a = [...left];
  const b = [...right];
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const order = a[index]!.codePointAt(0)! - b[index]!.codePointAt(0)!;
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

/**
 * The file view's order: the snapshot's files in GitLab's order (§13.4.1). The
 * snapshot itself stays in plain path order — fileIds and hunkIds come from it.
 * The left tree and the full diff both use this.
 */
export function gitLabFileOrder<T extends DiffFile>(files: readonly T[]): T[] {
  return [...files].sort((left, right) => compareGitLabPaths(filePath(left), filePath(right)));
}

/** Files as a folder tree in GitLab's order (§13.4.1), with single-child folder chains joined. */
export function fileTree(diff: DiffSnapshot, viewed: ReadonlySet<string>): FileTreeNode[] {
  const root: DirectoryNode = { kind: "dir", path: "", name: "", fileCount: 0, children: [] };
  const folders = new Map<string, DirectoryNode>([["", root]]);
  for (const file of gitLabFileOrder(diff.files)) {
    const entry = fileEntry(file, viewed);
    const segments = entry.path.split("/");
    let parent = root;
    root.fileCount += 1;
    for (let depth = 1; depth < segments.length; depth += 1) {
      const path = segments.slice(0, depth).join("/");
      let folder = folders.get(path);
      if (!folder) {
        folder = { kind: "dir", path, name: segments[depth - 1]!, fileCount: 0, children: [] };
        folders.set(path, folder);
        parent.children.push(folder);
      }
      folder.fileCount += 1;
      parent = folder;
    }
    parent.children.push({ kind: "file", entry });
  }
  return root.children.map(joinSingleFolders);
}

function joinSingleFolders(node: FileTreeNode): FileTreeNode {
  if (node.kind === "file") return node;
  let folder = node;
  let name = node.name;
  for (let only = folder.children[0]; folder.children.length === 1 && only?.kind === "dir"; only = folder.children[0]) {
    folder = only;
    name = `${name}/${folder.name}`;
  }
  return { ...folder, name, children: folder.children.map(joinSingleFolders) };
}

// ---------------------------------------------------------------------------
// File tree rows (§13.4.2)
// ---------------------------------------------------------------------------

const FILE_TYPE_ICONS: Record<string, "file-vue" | "file-ts" | "file-json" | "file-md" | "file-yaml"> = {
  vue: "file-vue",
  ts: "file-ts",
  tsx: "file-ts",
  mts: "file-ts",
  cts: "file-ts",
  json: "file-json",
  md: "file-md",
  yaml: "file-yaml",
  yml: "file-yaml",
};

/** The file's extension, lower-cased ("" without one): picks the type glyph and its colour. */
export function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function fileTypeIcon(name: string): "file" | (typeof FILE_TYPE_ICONS)[string] {
  return FILE_TYPE_ICONS[fileExtension(name)] ?? "file";
}

/**
 * A name cut so the end survives truncation: a file keeps its extension
 * (`ResourceCon….vue`), a joined folder chain its last folder
 * (`en-US/vi…/model-service`). `head` takes the ellipsis, `tail` never shrinks.
 */
export function splitForEllipsis(name: string, kind: "file" | "dir"): { head: string; tail: string } {
  const at = kind === "file" ? name.lastIndexOf(".") : name.lastIndexOf("/");
  return at > 0 ? { head: name.slice(0, at), tail: name.slice(at) } : { head: name, tail: "" };
}

/**
 * What a renamed file's second row shows, struck through: the old file name
 * when the name changed, else the old path from where it parts with the new
 * one (`hooks/useQuota.ts`). Null for files that were not renamed.
 */
export function renamedFrom(file: DiffFile): string | null {
  if (file.change !== "renamed" || !file.oldPath || !file.newPath || file.oldPath === file.newPath) return null;
  const previous = file.oldPath.split("/");
  const current = file.newPath.split("/");
  if (previous.at(-1) !== current.at(-1)) return previous.at(-1)!;
  let shared = 0;
  while (shared < previous.length - 1 && previous[shared] === current[shared]) shared += 1;
  return previous.slice(shared).join("/");
}

export const CHANGE_LABELS: Record<DiffFile["change"], string> = { added: "新增", deleted: "删除", renamed: "重命名", modified: "修改" };
export const CHANGE_LETTERS: Partial<Record<DiffFile["change"], string>> = { added: "A", deleted: "D", renamed: "R" };

/** "N/M 已看" over the whole MR: every hunk of every non-generated file. */
export function diffViewedProgress(diff: DiffSnapshot, viewed: ReadonlySet<string>): Progress {
  return progressOf(diff.files.flatMap(fileViewableHunkIds), viewed);
}

/**
 * The hunk head label in the file view:「单元 g2.u1 · 撤销会切断已打开的会话」.
 * A §17.1 placeholder names its group instead:「整理中 · 分享页前端」while the
 * view is generating,「未完成 · 分享页前端」once it stopped without the group.
 */
export function hunkOwnerLabel(unit: NormalizedUnit, content?: NormalizedReviewView, generating = false): string {
  if (unit.placeholder) {
    const title = content?.groups?.find((group) => group.groupId === unit.groupId)?.title ?? unit.title.replace(/^整理中[：:]\s*/, "");
    return `${generating ? "整理中" : "未完成"} · ${title}`;
  }
  return `单元 ${unit.unitId} · ${unit.title}`;
}

// ---------------------------------------------------------------------------
// Generating: §13.2 batch progress (§13.8-2)
// ---------------------------------------------------------------------------

export interface GenerationRow {
  groupId: string;
  title: string;
  status: ReviewViewProgressGroup["status"];
  /**「已完成」「整理中…」「等待」「失败 · 由服务端兜底」. */
  label: string;
}

export interface GenerationDisplay {
  /** single: organized in one round (no progress); plan: the planning round; units: group rounds. */
  phase: "single" | "plan" | "units";
  title: string;
  description: string;
  /** 0–100, for the progress bar; null without one. */
  percent: number | null;
  rows: GenerationRow[];
}

const GROUP_STATUS_LABELS: Record<ReviewViewProgressGroup["status"], string> = {
  done: "已完成",
  running: "整理中…",
  pending: "等待",
  failed: "失败 · 由服务端兜底",
};

export function generationDisplay(progress: ReviewViewProgress | null | undefined): GenerationDisplay {
  if (!progress) {
    return {
      phase: "single",
      title: "正在生成审查视图",
      description: "正在组织语义单元并逐条核实证据。已发布的 MR 审查评论不受影响，你可以先查看 review 任务。页面会自动刷新。",
      percent: null,
      rows: [],
    };
  }
  if (progress.phase === "plan") {
    return {
      phase: "plan",
      title: "正在规划变更分组",
      description: "变更较大，正在按业务逻辑规划非生成变更的分组。规划完成前，分组名称与数量还未确定。",
      percent: 0,
      rows: [],
    };
  }
  // §17: groups run in parallel and finish in any order, so the count is of finished groups, not a position.
  const total = Math.max(progress.groupsTotal, progress.groups?.length ?? 0);
  const done = Math.min(progress.groupsDone, total);
  return {
    phase: "units",
    title: total > 0 ? `整理中 · 已完成 ${done}/${total} 组` : "整理中",
    description: "规划已完成，正在分组整理单元并核实证据，几组同时进行。每组完成后即可阅读；单组失败时保留它的 diff，由服务端兜底。",
    percent: total > 0 ? Math.round((Math.min(progress.groupsDone, total) / total) * 100) : 0,
    rows: (progress.groups ?? []).map((group) => ({ ...group, label: GROUP_STATUS_LABELS[group.status] })),
  };
}
