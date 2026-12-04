/**
 * §18.15 (docs/design/review-view-design.md): units whose files belong
 * together, read from an entry inwards.
 *
 * - V22 (cohesion): a unit's source files should be connected on the head's
 *   code index — one calls, renders, references or tests the other, both use
 *   the same thing, or a short path through unchanged code joins them. A unit
 *   whose files fall apart gets `islands`, shown to the reader; it is never
 *   split, since the agent's narrative covers the unit as a whole and the
 *   index cannot see links made through strings, configuration or the DOM.
 * - V23 (reading path): inside a group, every unit that something in the
 *   group calls is read after at least one of its callers, and a tests-only
 *   unit after a unit it verifies; the groups follow the same rule. When the
 *   agent's order breaks it, the group is laid out again from its entries,
 *   depth first along the calls, the agent's order breaking ties. An order
 *   that already holds is never touched.
 *
 * Then the units' `dependsOn` come from the index (`withCodeIndexDependencies`,
 * pointing at where the reader comes from), and the entries are read off the
 * final dependencies. Without an index the agent's order and dependencies
 * stand; the view is still marked outside in, since the prompt asks for it.
 */
import {
  hunkLines,
  isTestPath,
  pathStem,
  type DiffSnapshot,
  type NormalizedReviewView,
  type NormalizedUnit,
  type ReviewViewReadingPath,
  type ValidationIssue,
} from "@ci-agent/shared";
import type { CodeIndex } from "../../services/code-index/code-index.ts";
import { hunkFacts, hunkLinks, MAX_PLAN_LINKS, withCodeIndexDependencies, type HunkLink } from "./code-deps.ts";
import type { ReviewViewNormalizeResult } from "./normalize.ts";

/** A symbol used by more changed files than this is a shared utility, not a shared data flow. */
export const MAX_CO_USERS = 6;
/** Steps through unchanged code that still join two files of a unit (test → service → changed store). */
export const MAX_REACH_STEPS = 3;
/** At most this many entry hints go to the agent. */
export const MAX_ENTRY_HINTS = 40;

const TRIVIA_ONLY = new Set(["whitespace", "format", "moved"]);

interface RouteRecordFragment {
  type?: string;
  line?: number;
  end?: number;
}

interface HttpFragment {
  type?: string;
  line?: number;
  method?: string;
  path?: string;
  handlerId?: string;
}

export interface EntryHint {
  hunkId: string;
  /** `route`: inside a Vue Router record; `http`: a Fastify / Express route or its handler; `page`: a page component. */
  kind: "route" | "http" | "page";
  /** What it is: `GET /api/templates`, the route record's line, the page's path. */
  detail: string;
}

const PAGE_PATH = /(^|\/)(views|pages)\/[^/]+.*\.(vue|tsx|jsx)$/;

/**
 * Hunks where a change is triggered from outside: a route record, an HTTP
 * route or its handler, a page component. One hint per hunk, strongest kind.
 */
export function entryHints(diff: DiffSnapshot, index: CodeIndex): EntryHint[] {
  const hints: EntryHint[] = [];
  for (const file of diff.files) {
    const path = file.newPath;
    if (file.generated || file.binary || !path || isTestPath(path) || !index.hasFile(path)) continue;
    const entry = index.data.files[path];
    const records = ((entry?.routes ?? []) as RouteRecordFragment[]).filter((fragment) => fragment.type === "record" && fragment.line !== undefined);
    const routes = ((entry?.http ?? []) as HttpFragment[]).filter((fragment) => fragment.type === "route" && fragment.line !== undefined);
    for (const hunk of file.hunks) {
      const added = hunkLines(hunk).filter((line) => line.kind === "add" && line.newLine !== undefined).map((line) => line.newLine!);
      if (added.length === 0) continue;
      const http = routes.find((route) => {
        if (added.includes(route.line!)) return true;
        const handler = route.handlerId ? index.symbol(route.handlerId) : undefined;
        return handler !== undefined && handler.path === path && added.some((line) => handler.line <= line && line <= handler.end);
      });
      if (http) {
        hints.push({ hunkId: hunk.hunkId, kind: "http", detail: `${(http.method ?? "").toUpperCase()} ${http.path ?? ""}`.trim() || `${path}:${http.line}` });
        continue;
      }
      const record = records.find((fragment) => added.some((line) => fragment.line! <= line && line <= (fragment.end ?? fragment.line!)));
      if (record) {
        hints.push({ hunkId: hunk.hunkId, kind: "route", detail: `${path}:${record.line}` });
        continue;
      }
      if (PAGE_PATH.test(path)) hints.push({ hunkId: hunk.hunkId, kind: "page", detail: path });
    }
  }
  return hints.slice(0, MAX_ENTRY_HINTS);
}

/**
 * §18.15: what a single round or a group round is told about its hunks:
 * the cross-file links (`from` uses what `to` adds or changes) and the entry
 * hints. Empty when the index is not the diff's head.
 */
export function roundCodeHints(diff: DiffSnapshot, index: CodeIndex | undefined): { codeLinks?: Array<{ from: string; to: string; via: string }>; entryHints?: EntryHint[] } {
  if (!index || index.headSha !== diff.headSha) return {};
  const fileOf = new Map(diff.files.flatMap((file) => file.hunks.map((hunk) => [hunk.hunkId, file.fileId] as const)));
  const codeLinks = hunkLinks(diff, index)
    .filter((link) => fileOf.get(link.from) !== fileOf.get(link.to))
    .slice(0, MAX_PLAN_LINKS)
    .map((link) => ({ from: link.from, to: link.to, via: link.via.slice(0, 3).join("；") }));
  const hints = entryHints(diff, index);
  return { ...(codeLinks.length ? { codeLinks } : {}), ...(hints.length ? { entryHints: hints } : {}) };
}

// ---------------------------------------------------------------------------
// The unit graph
// ---------------------------------------------------------------------------

interface UnitGraph {
  /** Caller unit → callee unit → weight. Links from test files never make a caller. */
  calls: Map<string, Map<string, number>>;
  /** Tests-only unit → units its tests use or share a file stem with. */
  verifies: Map<string, Set<string>>;
  testsOnly: Set<string>;
  /** Units holding an entry hint, with its strength (http / route 2, page 1). */
  entryScore: Map<string, number>;
}

function pathsOfHunks(diff: DiffSnapshot): Map<string, string> {
  return new Map(diff.files.flatMap((file) => file.hunks.map((hunk) => [hunk.hunkId, file.newPath ?? file.oldPath ?? ""] as const)));
}

function unitGraph(units: NormalizedUnit[], diff: DiffSnapshot, links: HunkLink[], hints: EntryHint[]): UnitGraph {
  const pathOf = pathsOfHunks(diff);
  const unitOf = new Map<string, string>();
  for (const unit of units) for (const hunkId of unit.hunkIds) unitOf.set(hunkId, unit.unitId);
  const testsOnly = new Set(
    units.filter((unit) => unit.hunkIds.length > 0 && unit.hunkIds.every((hunkId) => isTestPath(pathOf.get(hunkId) ?? ""))).map((unit) => unit.unitId),
  );
  const calls = new Map<string, Map<string, number>>();
  const verifies = new Map<string, Set<string>>();
  for (const link of links) {
    const user = unitOf.get(link.from);
    const definer = unitOf.get(link.to);
    if (!user || !definer || user === definer) continue;
    if (testsOnly.has(user)) {
      if (!testsOnly.has(definer)) verifies.set(user, (verifies.get(user) ?? new Set()).add(definer));
      continue;
    }
    if (isTestPath(pathOf.get(link.from) ?? "") || testsOnly.has(definer)) continue;
    const row = calls.get(user) ?? new Map<string, number>();
    row.set(definer, (row.get(definer) ?? 0) + link.via.length);
    calls.set(user, row);
  }
  // A tests-only unit the index does not link (DOM-driven, fixtures) still verifies a unit sharing its file stem.
  for (const testId of testsOnly) {
    if (verifies.has(testId)) continue;
    const test = units.find((unit) => unit.unitId === testId)!;
    const stems = new Set(test.hunkIds.map((hunkId) => pathStem(pathOf.get(hunkId) ?? "")));
    const targets = units.filter((unit) => !testsOnly.has(unit.unitId) && unit.hunkIds.some((hunkId) => stems.has(pathStem(pathOf.get(hunkId) ?? ""))));
    if (targets.length) verifies.set(testId, new Set(targets.map((unit) => unit.unitId)));
  }
  const entryScore = new Map<string, number>();
  for (const hint of hints) {
    const unit = unitOf.get(hint.hunkId);
    if (!unit) continue;
    entryScore.set(unit, Math.max(entryScore.get(unit) ?? 0, hint.kind === "page" ? 1 : 2));
  }
  return { calls, verifies, testsOnly, entryScore };
}

// ---------------------------------------------------------------------------
// V23: outside-in order
// ---------------------------------------------------------------------------

/**
 * One level of the order (the units of a group, or the groups of a view).
 * `ids` is the agent's order; `calls` and `verifies` are restricted to `ids`
 * by the caller. Returns `ids` itself when it already reads outside in.
 */
export function outsideInOrder(
  ids: string[],
  calls: ReadonlyMap<string, ReadonlyMap<string, number>>,
  verifies: ReadonlyMap<string, ReadonlySet<string>>,
  entryScore: ReadonlyMap<string, number> = new Map(),
): string[] {
  const members = new Set(ids);
  const rank = new Map(ids.map((id, at) => [id, at]));
  const tests = ids.filter((id) => verifies.has(id));
  const code = ids.filter((id) => !verifies.has(id));
  const callersOf = new Map<string, string[]>();
  for (const [caller, row] of calls) {
    if (!members.has(caller) || verifies.has(caller)) continue;
    for (const callee of row.keys()) {
      if (!members.has(callee) || callee === caller || verifies.has(callee)) continue;
      callersOf.set(callee, [...(callersOf.get(callee) ?? []), caller]);
    }
  }
  const holds = (order: string[]) => {
    const at = new Map(order.map((id, position) => [id, position]));
    const codeHolds = code.every((id) => {
      const callers = callersOf.get(id);
      return !callers || callers.some((caller) => at.get(caller)! < at.get(id)!);
    });
    const testsHold = tests.every((id) => {
      const targets = [...verifies.get(id)!].filter((target) => members.has(target));
      return targets.length === 0 || targets.some((target) => at.get(target)! < at.get(id)!);
    });
    return codeHolds && testsHold;
  };
  if (holds(ids)) return ids;

  // Depth first from the entries: a unit, then what it calls, then what those call.
  const byRank = (left: string, right: string) => rank.get(left)! - rank.get(right)!;
  const seen = new Set<string>();
  const laid: string[] = [];
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    laid.push(id);
    const callees = [...(calls.get(id)?.keys() ?? [])].filter((callee) => members.has(callee) && !verifies.has(callee)).sort(byRank);
    for (const callee of callees) visit(callee);
  };
  const roots = code
    .filter((id) => !callersOf.has(id))
    .sort((left, right) => (entryScore.get(right) ?? 0) - (entryScore.get(left) ?? 0) || byRank(left, right));
  for (const id of roots) visit(id);
  // What only a cycle reaches: in the agent's order.
  for (const id of code) visit(id);

  // Tests: right after the last unit they verify, else where the agent had them (after the unit before them).
  const order = [...laid];
  for (const id of tests) {
    const targets = [...verifies.get(id)!].filter((target) => order.includes(target));
    let at: number;
    if (targets.length) {
      at = Math.max(...targets.map((target) => order.indexOf(target))) + 1;
    } else {
      const before = ids.slice(0, rank.get(id)).filter((other) => order.includes(other)).pop();
      at = before === undefined ? 0 : order.indexOf(before) + 1;
    }
    // Keep tests landing on the same spot in the agent's order.
    while (at < order.length && tests.includes(order[at]!) && rank.get(order[at]!)! < rank.get(id)!) at += 1;
    order.splice(at, 0, id);
  }
  return order;
}

// ---------------------------------------------------------------------------
// V22: cohesion
// ---------------------------------------------------------------------------

/**
 * The islands of each unit's judged files: indexed, not a test, not only
 * whitespace / format / moved. Only units with at least two judged files
 * and more than one island are returned.
 */
export function unitIslands(units: NormalizedUnit[], diff: DiffSnapshot, index: CodeIndex, links: HunkLink[] = hunkLinks(diff, index)): Map<string, string[][]> {
  const pathOf = pathsOfHunks(diff);
  const trivia = new Map(diff.files.flatMap((file) => file.hunks.map((hunk) => [hunk.hunkId, hunk.trivia] as const)));
  const generated = new Set(diff.files.filter((file) => file.generated).flatMap((file) => file.hunks.map((hunk) => hunk.hunkId)));
  const facts = new Map(hunkFacts(diff, index).map((fact) => [fact.hunkId, fact]));

  // Per file: what its hunks define and use.
  const defines = new Map<string, Set<string>>();
  const uses = new Map<string, Set<string>>();
  for (const fact of facts.values()) {
    for (const id of fact.defines) defines.set(fact.path, (defines.get(fact.path) ?? new Set()).add(id));
    for (const id of fact.uses.keys()) uses.set(fact.path, (uses.get(fact.path) ?? new Set()).add(id));
  }
  // Repository symbols a few changed files use alike.
  const usersOf = new Map<string, Set<string>>();
  for (const [path, ids] of uses) {
    for (const id of ids) {
      const symbol = index.symbol(id);
      if (!symbol || symbol.kind === "module" || !index.hasFile(symbol.path)) continue;
      usersOf.set(id, (usersOf.get(id) ?? new Set()).add(path));
    }
  }
  const direct = new Set<string>();
  const join = (left: string, right: string) => {
    if (left === right) return;
    direct.add(`${left}\n${right}`);
    direct.add(`${right}\n${left}`);
  };
  for (const link of links) join(pathOf.get(link.from) ?? "", pathOf.get(link.to) ?? "");
  for (const paths of usersOf.values()) {
    if (paths.size < 2 || paths.size > MAX_CO_USERS) continue;
    const list = [...paths];
    for (const left of list) for (const right of list) join(left, right);
  }
  const reachCache = new Map<string, Set<string>>();
  /** Symbols that reach something `path`'s hunks define, within `MAX_REACH_STEPS`. */
  const reaching = (path: string) => {
    let set = reachCache.get(path);
    if (!set) {
      set = new Set<string>();
      for (const id of defines.get(path) ?? []) for (const caller of index.callersOf(id, { depth: MAX_REACH_STEPS }).keys()) set.add(caller);
      reachCache.set(path, set);
    }
    return set;
  };
  const reaches = (from: string, to: string) => {
    const set = reaching(to);
    for (const id of [...(defines.get(from) ?? []), ...(uses.get(from) ?? [])]) if (set.has(id)) return true;
    return false;
  };
  const connected = (left: string, right: string) => direct.has(`${left}\n${right}`) || reaches(left, right) || reaches(right, left);

  const out = new Map<string, string[][]>();
  for (const unit of units) {
    if (unit.synthetic) continue;
    const judged = [...new Set(
      unit.hunkIds
        .filter((hunkId) => !generated.has(hunkId) && !TRIVIA_ONLY.has(trivia.get(hunkId) ?? ""))
        .map((hunkId) => pathOf.get(hunkId) ?? "")
        .filter((path) => path && !isTestPath(path) && index.hasFile(path)),
    )].sort();
    if (judged.length < 2) continue;
    const parent = new Map(judged.map((path) => [path, path]));
    const find = (path: string): string => {
      let current = path;
      while (parent.get(current) !== current) current = parent.get(current)!;
      return current;
    };
    for (let left = 0; left < judged.length; left += 1) {
      for (let right = left + 1; right < judged.length; right += 1) {
        const [a, b] = [judged[left]!, judged[right]!];
        if (find(a) !== find(b) && connected(a, b)) parent.set(find(a), find(b));
      }
    }
    const islands = new Map<string, string[]>();
    for (const path of judged) islands.set(find(path), [...(islands.get(find(path)) ?? []), path]);
    if (islands.size < 2) continue;
    out.set(unit.unitId, [...islands.values()].sort((left, right) => right.length - left.length || left[0]!.localeCompare(right[0]!)));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

/** Units no unit of their group leads to, that lead to at least one; tests-only units never. */
export function readingEntries(content: Pick<NormalizedReviewView, "units" | "readingOrder">, testsOnly: ReadonlySet<string> = new Set()): string[] {
  const groupOf = new Map(content.units.map((unit) => [unit.unitId, unit.groupId]));
  const leadsIn = new Set<string>();
  const leadsOn = new Set<string>();
  for (const unit of content.units) {
    for (const id of unit.dependsOn ?? []) {
      if (groupOf.get(id) !== unit.groupId) continue;
      leadsIn.add(unit.unitId);
      leadsOn.add(id);
    }
  }
  const order = content.readingOrder ?? content.units.map((unit) => unit.unitId);
  const synthetic = new Set(content.units.filter((unit) => unit.synthetic).map((unit) => unit.unitId));
  return order.filter((id) => leadsOn.has(id) && !leadsIn.has(id) && !synthetic.has(id) && !testsOnly.has(id));
}

// ---------------------------------------------------------------------------
// The finalize step
// ---------------------------------------------------------------------------

/** `list` with the items `movable` picks replaced, slot by slot, by `sequence`; the others keep their places. */
function replaceSlots<T>(list: readonly T[], movable: (item: T) => boolean, sequence: readonly T[]): T[] {
  const queue = [...sequence];
  return list.map((item) => (movable(item) ? queue.shift()! : item));
}

/**
 * §18.15 on a finished READY view: V23 reorders against the index, the
 * units' dependencies come from it (§18.5 ②, outside in), V22 marks units
 * whose files fall apart, and `readingPath` records the result. Without an
 * index (or one of another head) only `readingPath` is added, from the
 * agent's order and dependencies.
 */
export function withReadingPath(result: ReviewViewNormalizeResult, diff: DiffSnapshot, index: CodeIndex | undefined): ReviewViewNormalizeResult {
  if (result.status !== "READY" || !result.content) return result;
  const usable = index !== undefined && index.headSha === diff.headSha;
  const repairs: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  let content: NormalizedReviewView = {
    ...result.content,
    units: result.content.units.map((unit) => {
      if (!unit.islands) return unit;
      const next = { ...unit };
      delete next.islands;
      return next;
    }),
  };
  let reordered = 0;
  let groupsReordered = false;
  let testsOnly = new Set<string>();

  if (usable) {
    const links = hunkLinks(diff, index);
    const hints = entryHints(diff, index);
    const real = content.units.filter((unit) => !unit.synthetic);
    const graph = unitGraph(real, diff, links, hints);
    testsOnly = graph.testsOnly;
    const order = content.readingOrder ?? content.units.map((unit) => unit.unitId);
    const synthetic = new Set(content.units.filter((unit) => unit.synthetic).map((unit) => unit.unitId));
    const groupOf = new Map(content.units.map((unit) => [unit.unitId, unit.groupId]));

    // Units, group by group.
    const groupIds = [...new Set(order.filter((id) => !synthetic.has(id)).map((id) => groupOf.get(id)!))];
    const unitsOf = new Map<string, string[]>();
    for (const id of order) if (!synthetic.has(id)) unitsOf.set(groupOf.get(id)!, [...(unitsOf.get(groupOf.get(id)!) ?? []), id]);
    const verifiesOf = (ids: string[]) => {
      const members = new Set(ids);
      const out = new Map<string, Set<string>>();
      for (const id of ids) if (graph.testsOnly.has(id)) out.set(id, new Set([...(graph.verifies.get(id) ?? [])].filter((target) => members.has(target))));
      return out;
    };
    for (const groupId of groupIds) {
      const ids = unitsOf.get(groupId)!;
      const next = outsideInOrder(ids, graph.calls, verifiesOf(ids), graph.entryScore);
      if (next !== ids) {
        const moved = next.filter((id, at) => ids[at] !== id).length;
        reordered += moved;
        unitsOf.set(groupId, next);
        repairs.push({
          rule: "V23.order",
          path: "readingOrder",
          message: `组 ${groupId} 的阅读顺序没有从入口往里走（有单元排在所有调用它的单元之前，或测试排在它验证的单元之前），已按代码索引的调用关系由外向内重排，${moved} 个单元换了位置。`,
        });
      }
    }

    // Groups: the same rule one level up, from the units' calls across groups.
    const realGroups = content.groups.filter((group) => !group.synthetic).map((group) => group.groupId);
    const groupOrder = groupIds.filter((id) => realGroups.includes(id));
    if (groupOrder.length > 1) {
      const groupCalls = new Map<string, Map<string, number>>();
      for (const [caller, row] of graph.calls) {
        for (const [callee, weight] of row) {
          const [from, to] = [groupOf.get(caller)!, groupOf.get(callee)!];
          if (from === to) continue;
          const groupRow = groupCalls.get(from) ?? new Map<string, number>();
          groupRow.set(to, (groupRow.get(to) ?? 0) + weight);
          groupCalls.set(from, groupRow);
        }
      }
      // A group of only tests reads after a group it verifies.
      const groupVerifies = new Map<string, Set<string>>();
      for (const groupId of groupOrder) {
        const ids = unitsOf.get(groupId)!;
        if (!ids.every((id) => graph.testsOnly.has(id))) continue;
        const targets = new Set(ids.flatMap((id) => [...(graph.verifies.get(id) ?? [])].map((target) => groupOf.get(target)!)).filter((target) => target !== groupId));
        groupVerifies.set(groupId, targets);
      }
      const groupScore = new Map<string, number>();
      for (const [unit, score] of graph.entryScore) groupScore.set(groupOf.get(unit)!, Math.max(groupScore.get(groupOf.get(unit)!) ?? 0, score));
      const nextGroups = outsideInOrder(groupOrder, groupCalls, groupVerifies, groupScore);
      if (nextGroups !== groupOrder) {
        groupsReordered = true;
        const moving = new Set(nextGroups);
        groupIds.splice(0, groupIds.length, ...replaceSlots(groupIds, (id) => moving.has(id), nextGroups));
        repairs.push({
          rule: "V23.groups",
          path: "groups",
          message: `组的顺序没有从入口组往里走，已按组间的调用关系由外向内重排为 ${nextGroups.join(" → ")}。`,
        });
      }
    }
    if (reordered > 0 || groupsReordered) {
      // Synthetic units keep their slots; the other slots take the new sequence.
      const sequence = groupIds.flatMap((groupId) => unitsOf.get(groupId) ?? []);
      const readingOrder = replaceSlots(order, (id) => !synthetic.has(id), sequence);
      const moving = new Set(groupIds);
      const byId = new Map(content.groups.map((group) => [group.groupId, group]));
      const groups = groupsReordered
        ? replaceSlots(content.groups, (group) => moving.has(group.groupId), groupIds.filter((id) => byId.has(id)).map((id) => byId.get(id)!))
        : content.groups;
      content = { ...content, readingOrder, groups };
    }

    // The plan's group dependencies must agree with the final order (!245 review): a declared group
    // read later is either the plan's old inside-out direction or contradicted by the index; keeping it
    // would draw a reversed dashed edge on the group graph and hide the entry group.
    const groupAt = new Map(content.groups.map((group, at) => [group.groupId, at]));
    let dropped = 0;
    const groups = content.groups.map((group) => {
      if (!group.dependsOn?.length) return group;
      const kept = group.dependsOn.filter((id) => (groupAt.get(id) ?? Number.POSITIVE_INFINITY) < groupAt.get(group.groupId)!);
      if (kept.length === group.dependsOn.length) return group;
      dropped += group.dependsOn.length - kept.length;
      const next = { ...group };
      if (kept.length) next.dependsOn = kept;
      else delete next.dependsOn;
      return next;
    });
    if (dropped > 0) {
      content = { ...content, groups };
      repairs.push({
        rule: "V23.group_deps",
        path: "groups",
        message: `规划声明的 ${dropped} 条组间关系指向阅读顺序在后的组，与由外向内的顺序相反，已移除。`,
      });
    }

    // V22 on the units as they stand.
    const islands = unitIslands(real, diff, index, links);
    if (islands.size) {
      content = { ...content, units: content.units.map((unit) => (islands.has(unit.unitId) ? { ...unit, islands: islands.get(unit.unitId)! } : unit)) };
      for (const [unitId, parts] of islands) {
        warnings.push({
          rule: "V22.islands",
          path: `units[${content.units.findIndex((unit) => unit.unitId === unitId)}]`,
          message: `单元 ${unitId} 的源文件在代码索引里分成 ${parts.length} 块互不调用、互不引用：${parts.map((part) => part.map((path) => path.split("/").pop()).join("、")).join(" ｜ ")}。`,
        });
      }
    }
  }

  let next: ReviewViewNormalizeResult = {
    ...result,
    content,
    validation: { ...result.validation, repairs: [...result.validation.repairs, ...repairs], warnings: [...result.validation.warnings, ...warnings] },
  };
  if (usable) {
    next = withCodeIndexDependencies(next, diff, index);
    next = withoutLaterUnitDependencies(next);
  }
  if (!usable) {
    // Without the index, a tests-only unit is still known by its paths.
    const pathOf = pathsOfHunks(diff);
    testsOnly = new Set(content.units.filter((unit) => unit.hunkIds.length > 0 && unit.hunkIds.every((hunkId) => isTestPath(pathOf.get(hunkId) ?? ""))).map((unit) => unit.unitId));
  }
  const finalContent = next.content!;
  const readingPath: ReviewViewReadingPath = {
    direction: "outside-in",
    source: usable && finalContent.dependencySource ? "code-index" : "agent",
    entries: readingEntries(finalContent, testsOnly),
    reordered,
    ...(groupsReordered ? { groupsReordered: true as const } : {}),
  };
  return { ...next, content: { ...finalContent, readingPath } };
}

/**
 * V23.unit_deps (!245 review): once the index has reordered units, a `dependsOn` the agent kept may
 * point at a unit read later (it went b → a, the index puts c → a first and b last). The chain bar
 * would then say "entered from b" on step 2 and send the reader back to step 2 from b. A unit
 * depends only on units read before it; the rest are dropped. Mutual calls lose the edge that the
 * order already contradicts.
 */
function withoutLaterUnitDependencies(result: ReviewViewNormalizeResult): ReviewViewNormalizeResult {
  const content = result.content;
  if (!content) return result;
  const at = new Map((content.readingOrder ?? []).map((id, position) => [id, position]));
  let dropped = 0;
  const units = content.units.map((unit) => {
    if (!unit.dependsOn?.length) return unit;
    const own = at.get(unit.unitId);
    if (own === undefined) return unit;
    const kept = unit.dependsOn.filter((id) => (at.get(id) ?? Number.POSITIVE_INFINITY) < own);
    if (kept.length === unit.dependsOn.length) return unit;
    dropped += unit.dependsOn.length - kept.length;
    const next = { ...unit };
    if (kept.length) next.dependsOn = kept;
    else delete next.dependsOn;
    return next;
  });
  if (dropped === 0) return result;
  return {
    ...result,
    content: { ...content, units },
    validation: {
      ...result.validation,
      repairs: [
        ...result.validation.repairs,
        { rule: "V23.unit_deps", path: "units", message: `${dropped} 条单元依赖指向阅读顺序在后的单元，与重排后的由外向内顺序相反，已移除。` },
      ],
    },
  };
}
