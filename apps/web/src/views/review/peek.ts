/**
 * §18.8.14 the definition peek ("查看定义"), pure parts: which definition a
 * peek shows, its cache, the action row, the copied path, the panel height.
 * `DefinitionPeek.tsx` renders the panel.
 *
 * Not to be confused with §18.8.12's mini-card (`PeekCard` in HoverViews):
 * that is a read-only declaration on hovering a type name.
 */

import type {
  ReviewViewDefinitionSource,
  ReviewViewDependencyFallback,
  ReviewViewHoverDef,
  ReviewViewHoverRef,
  ReviewViewHoverSymbol,
  ReviewViewReferencePlace,
  ReviewViewReferences,
} from "@ci-agent/shared";

import type { ReviewViewDefinitionRequest } from "../../api.ts";
import type { DefinitionTarget } from "./hover.ts";
import type { LookupChainEntry } from "./PeekLookup.tsx";
import { readReviewPref, writeReviewPref } from "./prefs.ts";
import type { SyntaxSpan } from "./syntax.ts";

/** Where a peek is open: under the diff row `rowId`, for token `index` of `fileId`'s slice. */
export interface PeekTarget {
  /** The hovered token's element, for focus on close and for closing with it. */
  anchor: HTMLElement;
  /** `rowDomId` of the diff row the panel sits under. */
  rowId: string;
  fileId: string;
  side: "new" | "old";
  index: number;
  /** §18.8.12 the navigation stack above the token, carried over from the card. */
  trail: string[];
  /** §18.8.18 the tab shown:「定义」(default) or「引用」. */
  tab?: PeekTab;
  /** §18.8.19 levels reached through lookup cards in the peek's code (「查看定义」 there), after `trail`. */
  chain?: LookupChainEntry[];
}

/** §18.8.18 the peek's tabs; §18.8.21「文档」for a component or its attribute. */
export type PeekTab = "definition" | "references" | "docs";

export function peekSlotId(rowId: string): string {
  return `${rowId}-peek`;
}

/** The request for the level the peek shows (the token, or the last symbol of the trail). */
export function peekRequest(target: Pick<PeekTarget, "fileId" | "side" | "index" | "trail">, range?: { start: number; end: number }): ReviewViewDefinitionRequest {
  const symbol = target.trail[target.trail.length - 1];
  return { fileId: target.fileId, side: target.side, token: target.index, ...(symbol !== undefined ? { symbol } : {}), ...(range ?? {}) };
}

// ---------------------------------------------------------------------------
// Cache: per page, at most 50 answers, least recently used out; one fetch per key
// ---------------------------------------------------------------------------

export const PEEK_CACHE_LIMIT = 50;

export function peekCacheKey(viewId: string, request: ReviewViewDefinitionRequest): string {
  return [viewId, request.fileId, request.side, request.token, request.symbol ?? "", request.start ?? "", request.end ?? ""].join("|");
}

export class PeekCache<T = ReviewViewDefinitionSource> {
  private readonly entries = new Map<string, Promise<T>>();

  constructor(private readonly limit = PEEK_CACHE_LIMIT) {}

  /** The cached answer, or `load()`'s; a failed load is forgotten so「重试」asks again. */
  get(key: string, load: () => Promise<T>): Promise<T> {
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached;
    }
    const pending = load();
    pending.catch(() => {
      if (this.entries.get(key) === pending) this.entries.delete(key);
    });
    this.entries.set(key, pending);
    while (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value!);
    return pending;
  }

  /** Drops one answer (§18.8.18: a `pending` list is asked again). */
  forget(key: string): void {
    this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
  }
}

// ---------------------------------------------------------------------------
// Lines: merging「向上 / 向下加载 50 行」into what is shown
// ---------------------------------------------------------------------------

export const LOAD_MORE_LINES = 50;
/** The lines route's cap, which the definition route shares. */
export const MAX_PEEK_LINES = 200;

/** The range「向上加载」(`up`) or「向下加载」(`down`) asks for, or null at the file's edge. */
export function moreRange(source: Pick<ReviewViewDefinitionSource, "start" | "end" | "totalLines">, direction: "up" | "down"): { start: number; end: number } | null {
  if (source.totalLines === undefined) return null;
  if (direction === "up") return source.start > 1 ? { start: Math.max(1, source.start - LOAD_MORE_LINES), end: source.start - 1 } : null;
  return source.end < source.totalLines ? { start: source.end + 1, end: Math.min(source.totalLines, source.end + LOAD_MORE_LINES) } : null;
}

/** `more` read next to `shown`, as one source. A read that does not touch it replaces nothing. */
export function mergeSource(shown: ReviewViewDefinitionSource, more: ReviewViewDefinitionSource): ReviewViewDefinitionSource {
  if (more.end === shown.start - 1) return { ...shown, start: more.start, lines: [...more.lines, ...shown.lines] };
  if (more.start === shown.end + 1) return { ...shown, end: more.end, lines: [...shown.lines, ...more.lines] };
  return shown;
}

/**
 * §18.8.14 the footer under a dependency snippet: the lines shown, the
 * declaration's line, and what the per-snippet cap left out — the top of a
 * long doc comment (「注释已省略 N 行」) and/or the declaration's end. A
 * snippet stored before the cap was anchored on the declaration can stop
 * inside the doc comment; it says so, since only「重新生成」rebuilds it.
 */
export function dependencySnippetNote(source: Pick<ReviewViewDefinitionSource, "start" | "lines" | "nameLine" | "truncated" | "elidedAt" | "commentOmitted">): string {
  const parts = [`依赖的声明片段 · 显示 ${source.lines.length} 行`];
  const last = source.start + source.lines.length - 1;
  const reached = (source.elidedAt !== undefined && source.elidedAt > 0) || (source.nameLine >= source.start && source.nameLine <= last);
  parts.push(`声明在第 ${source.nameLine} 行`);
  if (source.commentOmitted !== undefined && source.commentOmitted > 0) parts.push(`注释已省略 ${source.commentOmitted} 行`);
  if (source.truncated) parts.push(reached ? "声明后半部分已截断" : "已截断，未包含声明本身（重新生成类型信息后可见）");
  return parts.join(" · ");
}

/** §18.8.14 the footer under a dependency's whole file read from the hover cache. */
export function dependencyFileNote(source: Pick<ReviewViewDefinitionSource, "totalLines">): string {
  return `依赖的完整源码 · 共 ${source.totalLines ?? 0} 行 · 读自类型信息的依赖缓存`;
}

/** §18.8.14 why the peek shows the stored snippet instead of the whole file; undefined when nothing to say. */
export function dependencyFallbackNote(reason: ReviewViewDependencyFallback | undefined): string | undefined {
  switch (reason) {
    case "evicted":
      return "完整文件已不在依赖缓存中（缓存已清理），显示生成类型信息时保存的声明片段；「重新生成」后可看完整文件";
    case "too_large":
      return "文件超过 2 MB，不读取完整文件，显示保存的声明片段";
    case "not_recorded":
      return "类型信息没有记录这个文件在依赖缓存中的位置（此功能上线前生成，或来自内置的 TypeScript），显示保存的声明片段";
    case "unreadable":
    case "rejected":
      return "完整文件无法读取，显示保存的声明片段";
    default:
      return undefined;
  }
}

/**
 * §18.8.14 the lines the peek colours: `highlightSnippet` takes at most
 * `maxChars`, so a file too long for that is coloured from the declaration's
 * first line (`anchor`, an index in `lines`: the doc comment or the
 * declaration, where the grammar starts clean) down, not from the file's top.
 * A line over `maxLineChars` ends the run there (the grammar state past it is
 * unknown).
 */
export function syntaxWindow(lines: readonly string[], anchor: number, maxChars: number, maxLineChars: number): { from: number; text: string } {
  const run = (from: number): { from: number; text: string; whole: boolean } => {
    const picked: string[] = [];
    let size = 0;
    for (let index = from; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (line.length > maxLineChars || size + line.length + 1 > maxChars) return { from, text: picked.join("\n"), whole: false };
      picked.push(line);
      size += line.length + 1;
    }
    return { from, text: picked.join("\n"), whole: true };
  };
  const top = run(0);
  const start = Math.max(0, Math.min(anchor, lines.length - 1));
  if (top.whole || start === 0) return { from: 0, text: top.text };
  const near = run(start);
  return { from: near.from, text: near.text };
}

// ---------------------------------------------------------------------------
// Header and actions
// ---------------------------------------------------------------------------

/** 「syntax.ts:212」, or for a dependency「@shikijs/types@4.4.3 · index.d.mts:238」. */
export function peekLocation(def: Pick<ReviewViewHoverDef, "path" | "line" | "external">): string {
  const file = def.path.split("/").pop() ?? def.path;
  return def.external ? `${def.external} · ${file}:${def.line}` : `${file}:${def.line}`;
}

/**
 * §18.8.16 the header's location: the whole path and line (a dependency's
 * path inside its package, the package as its own tag). `dir` is what may be
 * elided from the left when the header is narrow; `file` always shows.
 */
export function peekHeaderPath(def: Pick<ReviewViewHoverDef, "path" | "line" | "external">): { external?: string; dir: string; file: string } {
  const cut = def.path.lastIndexOf("/");
  return {
    ...(def.external ? { external: def.external } : {}),
    dir: cut >= 0 ? def.path.slice(0, cut + 1) : "",
    file: `${cut >= 0 ? def.path.slice(cut + 1) : def.path}:${def.line}`,
  };
}

/** What「复制路径」copies: `path:line`, a dependency as `name@version/path:line`. */
export function copiedPath(def: Pick<ReviewViewHoverDef, "path" | "line" | "external">): string {
  return def.external ? `${def.external}/${def.path}:${def.line}` : `${def.path}:${def.line}`;
}

export type PeekAction =
  | { kind: "open-diff"; target: Extract<DefinitionTarget, { kind: "diff" }> }
  | { kind: "reveal"; target: Extract<DefinitionTarget, { kind: "gap" }> }
  | { kind: "gitlab"; url: string };

/**
 * §18.8.14「面板里的操作」: the primary action first, then GitLab when it is
 * not already the primary; a dependency (or a def here) has none — copying
 * the path sits in the header (§18.8.16).
 */
export function peekActions(target: DefinitionTarget | null): PeekAction[] {
  if (!target) return [];
  switch (target.kind) {
    case "diff":
      return [{ kind: "open-diff", target }];
    case "gap":
      return [{ kind: "reveal", target }, { kind: "gitlab", url: target.url }];
    case "gitlab":
      return [{ kind: "gitlab", url: target.url }];
    default:
      return [];
  }
}

/** 「展开到此处」 reads the declaration and 5 lines either side (§18.8.14), at most the route's 200. */
export function revealLines(def: Pick<ReviewViewHoverDef, "line" | "startLine" | "endLine">): { first: number; last: number } {
  const first = Math.max(1, (def.startLine ?? def.line) - 5);
  const last = Math.min(first + MAX_PEEK_LINES - 1, (def.endLine ?? def.line) + 5);
  return { first, last };
}

// ---------------------------------------------------------------------------
// Height: 8–40 code lines, remembered in localStorage, at most 60% of the window
// ---------------------------------------------------------------------------

export const PEEK_LINE_PX = 20;
export const PEEK_DEFAULT_LINES = 16;
export const PEEK_MIN_LINES = 8;
export const PEEK_MAX_LINES = 40;

export function clampPeekHeight(pixels: number, windowHeight: number): number {
  const max = Math.min(PEEK_MAX_LINES * PEEK_LINE_PX, Math.floor(windowHeight * 0.6));
  return Math.round(Math.max(PEEK_MIN_LINES * PEEK_LINE_PX, Math.min(max, pixels)));
}

/** Kept with the other display preferences (§18.10.9); clamped against the current window on read. */
export function readPeekHeight(storage: Pick<Storage, "getItem"> | undefined, windowHeight: number): number {
  return clampPeekHeight(readReviewPref(storage, "peekHeight") ?? PEEK_DEFAULT_LINES * PEEK_LINE_PX, windowHeight);
}

export function writePeekHeight(storage: Pick<Storage, "getItem" | "setItem"> | undefined, pixels: number): void {
  writeReviewPref(storage, "peekHeight", Math.round(pixels));
}

/** The code pane's scrollTop that puts `nameLine` a third of the way down. */
export function nameLineScroll(source: Pick<ReviewViewDefinitionSource, "start" | "nameLine">, paneHeight: number, lineHeight = PEEK_LINE_PX): number {
  const offset = (source.nameLine - source.start) * lineHeight;
  return Math.max(0, offset - Math.floor(paneHeight / 3));
}

// ---------------------------------------------------------------------------
// §18.8.16 type names in the code pane
// ---------------------------------------------------------------------------

/**
 * The names the code pane may link: the level's resolved refs (the token's
 * signature or the symbol's declaration text) by name. A name meaning two
 * different symbols (`A.Item`, `B.Item`) is left out, and so is a ref to a
 * symbol the slice lacks or one that did not resolve.
 */
export function codeRefNames(text: string, refs: readonly ReviewViewHoverRef[] | undefined, symbols: Readonly<Record<string, ReviewViewHoverSymbol>>): Map<string, string> {
  const names = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const ref of refs ?? []) {
    if (ref.id === undefined || !symbols[ref.id]) continue;
    const name = text.slice(ref.at, ref.at + ref.len);
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
    const known = names.get(name);
    if (known !== undefined && known !== ref.id) ambiguous.add(name);
    else names.set(name, ref.id);
  }
  for (const name of ambiguous) names.delete(name);
  return names;
}

/**
 * Where `line` names one of `names`, as `[start, end)` runs with the symbol
 * id. Only a line the highlighter coloured counts: its spans tell comments
 * and strings (words there stay plain) from code. Without them — no grammar,
 * a failed highlight, or a line at or past the highlighter's long-line guard
 * — nothing links (copilot !241: a string or a trailing comment would).
 */
export function codeLineRefs(line: string, names: ReadonlyMap<string, string>, spans: readonly SyntaxSpan[] | undefined): Array<{ start: number; end: number; id: string }> {
  if (names.size === 0 || !spans) return [];
  const quiet = spans.filter((span) => span.kind === "comment" || span.kind === "string" || span.kind === "plain-comment");
  const out: Array<{ start: number; end: number; id: string }> = [];
  for (const match of line.matchAll(/[A-Za-z_$][\w$]*/g)) {
    const id = names.get(match[0]);
    if (id === undefined) continue;
    const start = match.index;
    const end = start + match[0].length;
    if (quiet.some((span) => span.start < end && span.end > start)) continue;
    out.push({ start, end, id });
  }
  return out;
}

// ---------------------------------------------------------------------------
// §18.8.18 查看引用: the「引用」tab's pure parts
// ---------------------------------------------------------------------------

/** While the list is `pending` and the tab is open, it is asked again after 5 s, 7.5 s, then every 10 s (§18.8.4's back-off). */
export const REFERENCE_POLL_MS = [5_000, 7_500, 10_000] as const;

export function referencePollDelay(attempt: number): number {
  return REFERENCE_POLL_MS[Math.min(attempt, REFERENCE_POLL_MS.length - 1)]!;
}

/** The references cache key: the level's definition request without a line range. */
export function referencesCacheKey(viewId: string, request: ReviewViewDefinitionRequest): string {
  return ["refs", viewId, request.fileId, request.side, request.token, request.symbol ?? ""].join("|");
}

/**
 * The preview source cache key: the list's key plus the place (path and
 * line, not its id: ids change when a pending list turns precise) and the lines.
 */
export function referenceSourceCacheKey(viewId: string, request: ReviewViewDefinitionRequest & { path: string; line: number }): string {
  return [referencesCacheKey(viewId, request), request.path, request.line, request.start ?? "", request.end ?? ""].join("|");
}

/** 「引用」 or 「引用 23」: the tab shows the count once one is known. */
export function referencesTabLabel(answer: ReviewViewReferences | null): string {
  return answer && (answer.status === "ready" || answer.total > 0) && answer.source ? `引用 ${answer.total}` : "引用";
}

/** 「15 处 · 本次改动 3 处 · 4 个文件」 */
export function referencesSummary(answer: Pick<ReviewViewReferences, "total" | "changed" | "files">): string {
  const parts = [`${answer.total} 处`];
  if (answer.changed > 0) parts.push(`本次改动 ${answer.changed} 处`);
  parts.push(`${answer.files.length} 个文件`);
  return parts.join(" · ");
}

/** The one-block message of an answer with nothing listed (`none`): a title and a line under it. */
export function referencesNoneText(reason: ReviewViewReferences["reason"], scope?: string): { title: string; detail: string } {
  switch (reason) {
    case "budget":
      return { title: "这个符号的引用没有预先计算：超出预算", detail: "类型信息每次只为有限个定义计算引用（按本次改动优先），这个定义没有排上。" };
    case "too_many":
      return { title: "这个符号在本仓库用得太多，未算完", detail: "单个符号的引用计算超过了时间上限。" };
    case "lib_global":
      return { title: "标准库的全局符号不列引用", detail: "这类符号几乎在每个文件中使用，不预先计算引用。" };
    case "size_cap":
      return { title: "这个符号的引用没有保存：超出大小上限", detail: "本视图保存的引用超过了上限，排在后面的定义没有保存。" };
    case "error":
      return { title: "这个符号的引用计算失败", detail: "语言服务查询出错，可以重新生成类型信息后再试。" };
    case "not_indexed":
      return { title: "这个符号的引用没有预先计算", detail: "引用只为本次 diff 里的标识符计算；代码索引里也没有这个符号（局部变量、参数和依赖里的符号不在索引中）。" };
    case "unavailable":
      return { title: "这个视图没有引用信息", detail: "类型信息生成于此功能上线前，或部署关闭了引用计算；代码索引里也没有这个符号。" };
    default:
      return { title: "本仓库里没有找到其他使用处", detail: scope ?? "只搜索本仓库的源码，不含依赖。" };
  }
}

/**
 * The place selected when the list opens: the first on a changed line, else
 * the first; never the place the reader came from (`here`) when another exists.
 */
export function initialReference(answer: Pick<ReviewViewReferences, "files">, here?: { path: string; line: number }): number | undefined {
  const all = answer.files.flatMap((file) => file.refs.map((place) => ({ path: file.path, place })));
  const notHere = all.filter((entry) => !here || entry.path !== here.path || entry.place.line !== here.line);
  const pool = notHere.length > 0 ? notHere : all;
  return (pool.find((entry) => entry.place.where === "changed") ?? pool[0])?.place.id;
}

/** The places the list draws, in order (collapsed groups and, with `changedOnly`, unchanged places left out). */
export function visibleReferences(
  answer: Pick<ReviewViewReferences, "files">,
  collapsed: ReadonlySet<string>,
  changedOnly: boolean,
): Array<{ path: string; place: ReviewViewReferencePlace }> {
  const out: Array<{ path: string; place: ReviewViewReferencePlace }> = [];
  for (const file of answer.files) {
    if (collapsed.has(file.path)) continue;
    for (const place of file.refs) if (!changedOnly || place.where === "changed") out.push({ path: file.path, place });
  }
  return out;
}

/** The groups open at first: all of them, or only the first three past eight groups. */
export function initiallyCollapsed(answer: Pick<ReviewViewReferences, "files">): Set<string> {
  return new Set(answer.files.length > 8 ? answer.files.slice(3).map((file) => file.path) : []);
}

/** A place's line split around the name it uses, for the list row; undefined without text. */
export function referenceTextParts(place: Pick<ReviewViewReferencePlace, "text" | "textCol" | "len">): { before: string; name: string; after: string } | undefined {
  if (place.text === undefined) return undefined;
  if (place.textCol === undefined || place.len === undefined || place.textCol >= place.text.length) return { before: place.text, name: "", after: "" };
  const end = Math.min(place.text.length, place.textCol + place.len);
  return { before: place.text.slice(0, place.textCol), name: place.text.slice(place.textCol, end), after: place.text.slice(end) };
}

/** `apps/server/src/` and `review-view-hover.ts`: a group title's two halves. */
export function splitPath(path: string): { dir: string; base: string } {
  const at = path.lastIndexOf("/");
  return at < 0 ? { dir: "", base: path } : { dir: path.slice(0, at + 1), base: path.slice(at + 1) };
}
