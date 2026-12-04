/**
 * §18.5 ②: dependencies between a view's hunks and units, from the head's
 * code index instead of the agent's word.
 *
 * A hunk *uses* what the edges written on its added lines point at (calls,
 * component uses, member and type references), and *defines* the symbols its
 * added lines fall in or name. Hunk A depends on hunk B when A uses a symbol B
 * defines, or when A declares a route-meta permission key that B reads (a
 * route's `meta.workspacePermissions` and the guard reading it, the ordered sample).
 *
 * Used twice: the planning round of a batched view gets the cross-file hunk
 * links as hints (keep them in one group, or say which group comes first);
 * the finished view's units get their `dependsOn` from them, across groups
 * too — the one thing a group round, seeing its own group only, cannot write.
 * Since §18.15 the view reads outside in, so a unit's `dependsOn` points the
 * other way along a link: at the user (caller) of what it defines.
 */
import { hunkLines, isTestPath, type DiffSnapshot, type NormalizedReviewView, type NormalizedUnit } from "@ci-agent/shared";
import type { CodeIndex, CodeIndexEdgeKind } from "../../services/code-index/code-index.ts";
import type { ReviewViewNormalizeResult } from "./normalize.ts";

export interface HunkLink {
  /** The hunk that uses (reads after). */
  from: string;
  /** The hunk that defines (reads first). */
  to: string;
  /** What connects them, strongest first: `call useWorkspacePermissionStore`, `meta workspacePermissions`. */
  via: string[];
}

/** At most this many links go to the planning round, strongest first. */
export const MAX_PLAN_LINKS = 200;
/** At most this many index dependencies per unit, strongest first. */
export const MAX_UNIT_DEPENDENCIES = 6;

/** Edge kinds that make one change depend on another: everything but plain module-level values is evidence enough. */
const DEPENDENCY_KINDS: ReadonlySet<CodeIndexEdgeKind> = new Set(["call", "render", "lazy", "ref", "member", "value", "type", "impl"]);
const KIND_WORD: Record<CodeIndexEdgeKind, string> = {
  call: "调用",
  render: "使用组件",
  lazy: "懒加载",
  ref: "引用函数",
  member: "读取成员",
  value: "引用常量",
  type: "引用类型",
  impl: "实现",
};

interface RouteRecordFragment {
  type: "record";
  line?: number;
  end?: number;
  permissions?: Record<string, string>;
}

interface MetaRead {
  key: string;
  line?: number;
}

/** What one hunk defines and uses, by the index. */
export interface HunkFacts {
  hunkId: string;
  path: string;
  defines: Set<string>;
  uses: Map<string, CodeIndexEdgeKind>;
  declaresMeta: Set<string>;
  readsMeta: Set<string>;
}

export function hunkFacts(diff: DiffSnapshot, index: CodeIndex): HunkFacts[] {
  const out: HunkFacts[] = [];
  for (const file of diff.files) {
    if (file.generated || file.binary || !file.newPath || !index.hasFile(file.newPath)) continue;
    const path = file.newPath;
    const entry = index.data.files[path];
    const records = ((entry?.routes ?? []) as RouteRecordFragment[]).filter((fragment) => fragment.type === "record" && fragment.line !== undefined);
    const reads = (entry?.metaReads ?? []) as MetaRead[];
    const named = new Map<number, string[]>();
    for (const symbol of entry?.symbols ?? []) {
      if (symbol.nameLine === undefined || symbol.kind === "module") continue;
      named.set(symbol.nameLine, [...(named.get(symbol.nameLine) ?? []), symbol.id]);
    }
    for (const hunk of file.hunks) {
      const facts: HunkFacts = { hunkId: hunk.hunkId, path, defines: new Set(), uses: new Map(), declaresMeta: new Set(), readsMeta: new Set() };
      for (const line of hunkLines(hunk)) {
        if (line.kind !== "add" || line.newLine === undefined) continue;
        const at = line.newLine;
        const symbol = index.symbolAt(path, at);
        if (symbol && symbol.kind !== "module") facts.defines.add(symbol.id);
        // A change anywhere in an SFC changes the component its users render (!234 review): a parent's
        // `render` edge points at `X.vue#default`, not at the inner function that changed.
        if (path.endsWith(".vue")) facts.defines.add(`${path}#default`);
        for (const id of named.get(at) ?? []) facts.defines.add(id);
        for (const edge of index.edgesAt(path, at)) {
          if (DEPENDENCY_KINDS.has(edge.kind) && !facts.uses.has(edge.to)) facts.uses.set(edge.to, edge.kind);
        }
        // The innermost route record around the line, when it declares permissions.
        const record = records
          .filter((fragment) => fragment.line! <= at && at <= (fragment.end ?? fragment.line!))
          .sort((left, right) => ((left.end ?? left.line!) - left.line!) - ((right.end ?? right.line!) - right.line!))[0];
        for (const key of Object.keys(record?.permissions ?? {})) facts.declaresMeta.add(key);
        for (const read of reads) if (read.line === at) facts.readsMeta.add(read.key);
      }
      if (facts.defines.size || facts.uses.size || facts.declaresMeta.size || facts.readsMeta.size) out.push(facts);
    }
  }
  return out;
}

/** The short name of a symbol id: `src/a.ts#Store.has` → `Store.has`, a component → its file name. */
function shortName(id: string): string {
  const [file, name] = id.split("#");
  if (name === "default" && file?.endsWith(".vue")) return file.split("/").pop()!.replace(/\.vue$/, "");
  return name ?? id;
}

/** Hunk-level links of the diff; each pair once, with what connects it (strongest reason first). */
export function hunkLinks(diff: DiffSnapshot, index: CodeIndex): HunkLink[] {
  const facts = hunkFacts(diff, index);
  const definedBy = new Map<string, string[]>();
  const readersOf = new Map<string, string[]>();
  for (const hunk of facts) {
    for (const id of hunk.defines) definedBy.set(id, [...(definedBy.get(id) ?? []), hunk.hunkId]);
    for (const key of hunk.readsMeta) readersOf.set(key, [...(readersOf.get(key) ?? []), hunk.hunkId]);
  }
  const links = new Map<string, HunkLink>();
  const add = (from: string, to: string, reason: string) => {
    if (from === to) return;
    const key = `${from} ${to}`;
    const link = links.get(key) ?? { from, to, via: [] };
    if (!link.via.includes(reason)) link.via.push(reason);
    links.set(key, link);
  };
  for (const hunk of facts) {
    for (const [target, kind] of hunk.uses) {
      for (const definer of definedBy.get(target) ?? []) add(hunk.hunkId, definer, `${KIND_WORD[kind]} ${shortName(target)}`);
    }
    for (const key of hunk.declaresMeta) {
      for (const reader of readersOf.get(key) ?? []) add(hunk.hunkId, reader, `路由权限 meta.${key}`);
    }
  }
  return [...links.values()].sort((left, right) => right.via.length - left.via.length || left.from.localeCompare(right.from) || left.to.localeCompare(right.to));
}

/** The links worth showing the planning round: across files, strongest first, capped. */
export function planCodeLinks(diff: DiffSnapshot, index: CodeIndex): Array<{ from: string; to: string; via: string }> {
  const fileOf = new Map(diff.files.flatMap((file) => file.hunks.map((hunk) => [hunk.hunkId, file.fileId] as const)));
  return hunkLinks(diff, index)
    .filter((link) => fileOf.get(link.from) !== fileOf.get(link.to))
    .slice(0, MAX_PLAN_LINKS)
    .map((link) => ({ from: link.from, to: link.to, via: link.via.slice(0, 3).join("；") }));
}

/**
 * §18.5 ② / §18.15: the units' `dependsOn` from the index. Since §18.15 a
 * view reads outside in, so a unit depends on where the reader comes from:
 * the units whose hunks use what it adds or changes (its callers, the page
 * rendering it, the route declaring the meta key it reads). A tests-only unit
 * depends on the units its tests use instead — it is read after them. Links
 * from test files of any other unit say nothing about reading order and are
 * left out.
 *
 * A unit with a hunk in an indexed file gets those units (strongest first, at
 * most `MAX_UNIT_DEPENDENCIES`), across groups too; the agent's declaration is
 * kept only towards units the index cannot see (no hunk in an indexed file).
 * A unit without any indexed hunk keeps the agent's declaration whole.
 * Dependencies on a unit read later are left out (§15.1.3: no cycles), and
 * counted in a warning — so this runs on the final reading order, after
 * V23 (§18.15). Anything but a READY result comes back unchanged.
 */
export function withCodeIndexDependencies(result: ReviewViewNormalizeResult, diff: DiffSnapshot, index: CodeIndex): ReviewViewNormalizeResult {
  if (result.status !== "READY" || !result.content || index.headSha !== diff.headSha) return result;
  const content = result.content;
  const unitOfHunk = new Map<string, string>();
  for (const unit of content.units) for (const hunkId of unit.hunkIds) unitOfHunk.set(hunkId, unit.unitId);
  const indexedHunks = new Set(
    diff.files.filter((file) => !file.generated && file.newPath && index.hasFile(file.newPath)).flatMap((file) => file.hunks.map((hunk) => hunk.hunkId)),
  );
  const covered = new Set(content.units.filter((unit) => !unit.synthetic && unit.hunkIds.some((hunkId) => indexedHunks.has(hunkId))).map((unit) => unit.unitId));
  if (covered.size === 0) return result;

  const pathOfHunk = new Map(diff.files.flatMap((file) => file.hunks.map((hunk) => [hunk.hunkId, file.newPath ?? file.oldPath ?? ""] as const)));
  const testsOnly = new Set(
    content.units.filter((unit) => unit.hunkIds.length > 0 && unit.hunkIds.every((hunkId) => isTestPath(pathOfHunk.get(hunkId) ?? ""))).map((unit) => unit.unitId),
  );
  // unit → dependency unit → weight (links between their hunks)
  const weights = new Map<string, Map<string, number>>();
  for (const link of hunkLinks(diff, index)) {
    const user = unitOfHunk.get(link.from);
    const definer = unitOfHunk.get(link.to);
    if (!user || !definer || user === definer) continue;
    let unit: string;
    let dependency: string;
    if (testsOnly.has(user)) {
      // A tests-only unit reads after the code it verifies.
      [unit, dependency] = [user, definer];
    } else if (isTestPath(pathOfHunk.get(link.from) ?? "") || testsOnly.has(definer)) {
      continue;
    } else {
      // §18.15 outside in: the definer is reached from its user.
      [unit, dependency] = [definer, user];
    }
    if (!covered.has(unit)) continue;
    const row = weights.get(unit) ?? new Map<string, number>();
    row.set(dependency, (row.get(dependency) ?? 0) + link.via.length);
    weights.set(unit, row);
  }
  const order = content.readingOrder ?? content.units.map((unit) => unit.unitId);
  const position = new Map(order.map((id, at) => [id, at]));
  const readsBefore = (dependency: string, unit: string) =>
    (position.get(dependency) ?? Number.POSITIVE_INFINITY) < (position.get(unit) ?? Number.POSITIVE_INFINITY);
  let listed = 0;
  let againstOrder = 0;
  const units = content.units.map((unit): NormalizedUnit => {
    if (!covered.has(unit.unitId)) return unit;
    const fromIndex = [...(weights.get(unit.unitId) ?? new Map<string, number>()).entries()]
      .sort((left, right) => right[1] - left[1] || (position.get(left[0]) ?? 0) - (position.get(right[0]) ?? 0))
      .map(([id]) => id);
    const kept = fromIndex.filter((id) => readsBefore(id, unit.unitId));
    againstOrder += fromIndex.length - kept.length;
    const agentOutside = (unit.dependsOn ?? []).filter((id) => !covered.has(id) && !kept.includes(id));
    const dependsOn = [...kept.slice(0, MAX_UNIT_DEPENDENCIES), ...agentOutside];
    listed += dependsOn.length;
    const next: NormalizedUnit = { ...unit };
    delete next.dependsOn;
    return dependsOn.length ? { ...next, dependsOn } : next;
  });
  const next: NormalizedReviewView = {
    ...content,
    units,
    dependencySource: { kind: "code-index", headSha: index.headSha, units: covered.size, dependencies: listed },
  };
  return {
    ...result,
    content: next,
    validation: {
      ...result.validation,
      warnings: [
        ...result.validation.warnings,
        {
          rule: "V17.code_index",
          path: "units",
          message: `单元依赖由代码索引得出（head ${index.headSha.slice(0, 8)}）：${covered.size} 个单元、${listed} 条依赖` +
            (againstOrder > 0 ? `；另有 ${againstOrder} 条依赖指向阅读顺序在后的单元，为避免成环未列出` : "") + "。",
        },
      ],
    },
  };
}
