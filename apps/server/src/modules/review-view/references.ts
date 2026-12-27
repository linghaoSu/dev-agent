/**
 * §18.8.18 查看引用 (docs/design/review-view-design.md): who uses a token's
 * definition, as the peek's 「引用」 tab lists it. Pure: the route
 * (`modules/review-view/http/comments.ts`) reads the stored set or the head's code
 * index and hands them here.
 *
 * - precise: the extractors' references pass (`ReviewViewHoverReferenceSet`);
 * - index: the code index's incoming edges of the definition's symbol
 *   (line-level, no column or text; TS / Vue repo symbols only).
 *
 * Both are placed against the diff here (`where`, `hunkId`, `unitId`), so
 * the page never works out which line is changed.
 */
import {
  hunkLines,
  type DiffSnapshot,
  type NormalizedReviewView,
  type ReviewViewHoverDef,
  type ReviewViewHoverReference,
  type ReviewViewHoverReferenceSet,
  type ReviewViewHoverSource,
  type ReviewViewReferenceFile,
  type ReviewViewReferencePlace,
  type ReviewViewReferences,
} from "@ci-agent/shared";
import type { CodeIndex, CodeIndexEdgeKind } from "../../services/code-index/code-index.ts";

/** Places listed for a code-index answer (a precise set is capped by the extractor already). */
export const MAX_INDEX_REFERENCES = 100;

/** Edge kinds that are uses of the target (`impl` links a declaration to its implementation: not a use). */
const USE_KINDS: readonly CodeIndexEdgeKind[] = ["call", "render", "lazy", "ref", "member", "value", "type"];

/** One place before it is placed against the diff. */
export type RawReference = Pick<ReviewViewHoverReference, "path" | "line"> & Partial<Omit<ReviewViewHoverReference, "path" | "line">>;

/** Changed or context lines and file paths on exactly one side of the diff. */
export interface DiffPlaces {
  fileIdOf: Map<string, string>;
  line: Map<string, { where: "changed" | "diff"; hunkId: string; unitId?: string }>;
}

export function diffPlaces(diff: Pick<DiffSnapshot, "files">, content?: Pick<NormalizedReviewView, "units">, side: "new" | "old" = "new"): DiffPlaces {
  const unitOf = new Map<string, string>();
  for (const unit of content?.units ?? []) for (const hunkId of unit.hunkIds) unitOf.set(hunkId, unit.unitId);
  const fileIdOf = new Map<string, string>();
  const line = new Map<string, { where: "changed" | "diff"; hunkId: string; unitId?: string }>();
  for (const file of diff.files) {
    const path = side === "old" ? file.oldPath : file.newPath;
    if (!path || file.change === (side === "old" ? "added" : "deleted")) continue;
    fileIdOf.set(path, file.fileId);
    for (const hunk of file.hunks) {
      const unitId = unitOf.get(hunk.hunkId);
      for (const shown of hunkLines(hunk)) {
        const number = side === "old" ? shown.oldLine : shown.newLine;
        if (number === undefined || shown.kind === (side === "old" ? "add" : "del")) continue;
        line.set(`${path}:${number}`, {
          where: shown.kind === "context" ? "diff" : "changed",
          hunkId: hunk.hunkId,
          ...(unitId ? { unitId } : {}),
        });
      }
    }
  }
  return { fileIdOf, line };
}

/** `where` of a place: on an added line, a shown context line, folded away in a diff file, or outside the diff. */
export function placeOf(places: DiffPlaces, path: string, line: number): Pick<ReviewViewReferencePlace, "where" | "hunkId" | "unitId"> {
  const shown = places.line.get(`${path}:${line}`);
  if (shown) return shown;
  return { where: places.fileIdOf.has(path) ? "gap" : "outside" };
}

const WHERE_RANK: Record<ReviewViewReferencePlace["where"], number> = { changed: 0, diff: 1, gap: 1, outside: 2 };

/**
 * The places grouped by file: files with a change first, then the diff's other
 * files, then the rest; by path within each; by line within a file. `id` is
 * the place's index in `refs` (what `…/references/source` takes as `ref`).
 */
export function groupReferences(refs: RawReference[], places: DiffPlaces): { files: ReviewViewReferenceFile[]; changed: number } {
  const byPath = new Map<string, ReviewViewReferencePlace[]>();
  let changed = 0;
  refs.forEach((ref, id) => {
    const place = placeOf(places, ref.path, ref.line);
    if (place.where === "changed") changed += 1;
    const item: ReviewViewReferencePlace = {
      id,
      line: ref.line,
      ...(ref.col !== undefined ? { col: ref.col } : {}),
      ...(ref.len !== undefined ? { len: ref.len } : {}),
      ...(ref.text !== undefined ? { text: ref.text } : {}),
      ...(ref.textCol !== undefined ? { textCol: ref.textCol } : {}),
      ...(ref.write ? { write: true as const } : {}),
      ...(ref.in ? { in: ref.in } : {}),
      ...place,
    };
    byPath.set(ref.path, [...(byPath.get(ref.path) ?? []), item]);
  });
  const rank = (items: ReviewViewReferencePlace[]) => Math.min(...items.map((item) => WHERE_RANK[item.where]));
  const files = [...byPath.entries()]
    .map(([path, items]) => ({
      path,
      ...(places.fileIdOf.has(path) ? { fileId: places.fileIdOf.get(path)! } : {}),
      refs: items.sort((x, y) => x.line - y.line || (x.col ?? 0) - (y.col ?? 0)),
      rank: rank(items),
    }))
    .sort((x, y) => x.rank - y.rank || x.path.localeCompare(y.path))
    .map(({ rank: _rank, ...file }) => file);
  return { files, changed };
}

/** The language a definition's references were computed for, as the summary's `source` names it. */
export function referenceTool(def: Pick<ReviewViewHoverDef, "path" | "external">, source: Record<string, ReviewViewHoverSource> | undefined): string | undefined {
  if (!source) return undefined;
  if (def.path.endsWith(".go") || def.external?.startsWith("std@")) return source.go ? `go/types ${source.go.version}` : undefined;
  if (source.ts) return `TypeScript ${source.ts.version}`;
  return source.vue ? `vue-tsc ${source.vue.version}` : undefined;
}

/** 「已搜索 …」 for the language of the definition; undefined when nothing was recorded. */
export function referenceScope(def: Pick<ReviewViewHoverDef, "path" | "external">, scope: string[] | undefined): string | undefined {
  if (!scope?.length) return undefined;
  const go = def.path.endsWith(".go") || Boolean(def.external?.startsWith("std@"));
  const packages = scope.filter((entry) => / 个 Go 包$/.test(entry));
  const projects = scope.filter((entry) => !/ 个 Go 包$/.test(entry));
  if (go) return packages.length ? `已搜索 ${packages.join("、")}` : undefined;
  return projects.length ? `已搜索 TypeScript 工程 ${projects.map((dir) => (dir === "." ? "（仓库根目录）" : dir)).join("、")}` : undefined;
}

/** A precise answer from a stored set. */
export function preciseReferences(
  set: ReviewViewHoverReferenceSet,
  places: DiffPlaces,
  extra: { tool?: string; scope?: string },
): ReviewViewReferences {
  const { files, changed } = groupReferences(set.refs, places);
  return {
    status: "ready",
    source: "precise",
    ...(extra.tool ? { tool: extra.tool } : {}),
    ...(extra.scope ? { scope: extra.scope } : {}),
    ...(set.partial ? { partial: set.partial } : {}),
    total: set.total,
    listed: set.refs.length,
    changed,
    files,
  };
}

/**
 * The code index's symbol for a definition: the one in `def.path` whose name
 * line is `def.line` — several on one line only when `name` picks exactly one
 * (copilot !249: `export const a = 1, b = 2` must not answer `b` with `a`'s
 * uses) — else a `.vue` file's component. Undefined for a dependency, a file
 * the index does not have, a name it does not keep (locals, parameters,
 * object properties), or a line it cannot tell apart.
 */
export function indexSymbolFor(index: CodeIndex, def: Pick<ReviewViewHoverDef, "path" | "line" | "external">, name?: string): string | undefined {
  if (def.external || !index.hasFile(def.path)) return undefined;
  const entry = index.data.files[def.path];
  const onLine = (entry?.symbols ?? []).filter((symbol) => (symbol.nameLine ?? symbol.line) === def.line && symbol.kind !== "module");
  if (onLine.length === 1) return onLine[0]!.id;
  if (onLine.length > 1) {
    const named = name ? onLine.filter((symbol) => symbol.id.split("#")[1]?.split(".").pop() === name) : [];
    return named.length === 1 ? named[0]!.id : undefined;
  }
  if (def.path.endsWith(".vue") && index.symbol(`${def.path}#default`)) return `${def.path}#default`;
  return undefined;
}

/** A symbol id as a reader names the place it is in: `TaskStore.addLog`, a component's file name; nothing for a module's top level. */
function enclosingOf(id: string): string | undefined {
  const [file, name] = id.split("#");
  if (!name || name === "<module>") return undefined;
  if (name === "default" && file) return file.split("/").pop()!.replace(/\.[^.]+$/, "");
  return name;
}

/** Every use of `symbolId` in the index, one per line, by path and line (deterministic: ids index this list). */
export function indexReferenceList(index: CodeIndex, symbolId: string): RawReference[] {
  const seen = new Map<string, RawReference>();
  for (const edge of index.incoming(symbolId, USE_KINDS)) {
    const from = index.symbol(edge.from);
    if (!from) continue;
    const key = `${from.path}:${edge.line}`;
    if (seen.has(key)) continue;
    const enclosing = enclosingOf(edge.from);
    seen.set(key, { path: from.path, line: edge.line, ...(enclosing ? { in: enclosing } : {}) });
  }
  return [...seen.values()].sort((x, y) => x.path.localeCompare(y.path) || x.line - y.line);
}

/**
 * An index answer: the list's first `MAX_INDEX_REFERENCES` places (those in
 * the diff's changed lines first), `total` all of them.
 */
export function indexReferences(list: RawReference[], places: DiffPlaces, status: "ready" | "pending", reason?: ReviewViewReferences["reason"]): ReviewViewReferences {
  // Keep the ids of the full list (the source route resolves them there); list changed places first.
  const ranked = list
    .map((ref, id) => ({ ref, id, rank: WHERE_RANK[placeOf(places, ref.path, ref.line).where] }))
    .sort((x, y) => x.rank - y.rank || x.id - y.id)
    .slice(0, MAX_INDEX_REFERENCES)
    .sort((x, y) => x.id - y.id);
  const { files, changed } = groupReferences(ranked.map((entry) => entry.ref), places);
  for (const file of files) for (const place of file.refs) place.id = ranked[place.id]!.id;
  return {
    status,
    source: "index",
    ...(reason ? { reason } : {}),
    total: list.length,
    listed: ranked.length,
    changed,
    files,
  };
}

/** An answer with nothing listed: still computing, or neither source has it (`reason`). */
export function emptyReferences(status: "pending" | "none", reason?: ReviewViewReferences["reason"]): ReviewViewReferences {
  return { status, ...(reason ? { reason } : {}), total: 0, listed: 0, changed: 0, files: [] };
}

/** The window the source route returns around a place when no range is asked: 10 lines above, 20 below. */
export function referenceSourceWindow(line: number): { start: number; end: number } {
  return { start: Math.max(1, line - 10), end: line + 20 };
}
