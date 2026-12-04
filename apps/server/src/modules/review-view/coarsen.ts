/**
 * V21 (docs/design/review-view-design.md §18.13.9). A unit is one thing the
 * reviewer has to judge — a decision, a behaviour change or a finding — not a
 * code location. Understanding happens at the group level; judging at the
 * unit level. So, once the agent's answer is otherwise normalized:
 *
 * - a unit of only tests folds into the unit whose decision it verifies (the
 *   tests are that decision's evidence);
 * - a `wiring` / `mechanical` unit with nothing to judge folds into the unit
 *   whose decision it serves;
 * - a unit carrying a finding is never merged, however small; a `core` unit is
 *   a behaviour change and stays too. Size alone never merges anything.
 *
 * The unit merged into keeps its own title, narrative, self-assessment and
 * suggestion: the merged unit was `clean` + `approve`, so nothing reads more
 * optimistic afterwards. Each merge is recorded on the target as `absorbed`,
 * which only the server writes.
 */

import { isTestPath, pathStem, type AbsorbedUnit, type KeyLine, type RichText, type UnitRole, type UnitSelfAssessment } from "@ci-agent/shared";

/** The unit fields V21 reads and writes; the normalizer's working units have them all. */
export interface CoarsenUnit {
  unitId: string;
  title: string;
  synthetic?: true;
  hunkIds: string[];
  fileIds?: string[] | undefined;
  role?: UnitRole | undefined;
  dependsOn?: string[] | undefined;
  keyLines: KeyLine[];
  narrative: { briefed: RichText };
  selfAssessment?: UnitSelfAssessment | undefined;
  suggestion: { verdict: string; items: unknown[] };
  conflicts: unknown[];
  risks?: unknown[] | undefined;
  absorbed?: AbsorbedUnit[] | undefined;
}

export interface CoarsenSink {
  repair(rule: string, path: string, message: string): void;
}

/**
 * V21 runs on a single-round view from this many agent units up, and on a
 * group round of a batched view (§13.2) from `REVIEW_VIEW_COARSEN_MIN_ROUND_UNITS`
 * up. Below that a separate test unit is no burden to read.
 */
export const REVIEW_VIEW_COARSEN_MIN_UNITS = 8;
export const REVIEW_VIEW_COARSEN_MIN_ROUND_UNITS = 4;

const MAX_KEY_LINES = 8;
const ABSORBED_SUMMARY_MAX = 250;
const ROLE_WEIGHT: Record<UnitRole, number> = { core: 3, wiring: 2, mechanical: 1 };

/** A unit V21 must leave as it is: the agent is unsure, or there is something to act on. */
export function carriesFinding(unit: CoarsenUnit): boolean {
  return (
    unit.selfAssessment?.level !== "clean" ||
    unit.suggestion.verdict !== "approve" ||
    unit.suggestion.items.length > 0 ||
    unit.conflicts.length > 0 ||
    (unit.risks?.length ?? 0) > 0
  );
}

function plainText(text: RichText): string {
  const chars = [...text.map((segment) => segment.text).join("").trim()];
  return chars.length > ABSORBED_SUMMARY_MAX ? `${chars.slice(0, ABSORBED_SUMMARY_MAX - 1).join("")}…` : chars.join("");
}

/**
 * Applies V21 in place: `units` loses the merged units and every `dependsOn`
 * naming one of them now names where it went. Returns the reading order
 * without the merged units (undefined stays undefined).
 */
export function coarsenUnits(
  units: CoarsenUnit[],
  readingOrder: string[] | undefined,
  pathOf: (hunkId: string) => string | undefined,
  sink: CoarsenSink,
): string[] | undefined {
  const agent = units.filter((unit) => !unit.synthetic);
  const position = new Map(agent.map((unit, index) => [unit.unitId, index]));
  const ordered = readingOrder?.filter((id) => position.has(id)) ?? [];
  // The agent's order when it names each of its units once, otherwise their order in the answer.
  const rank = new Map<string, number>(
    ordered.length === agent.length && new Set(ordered).size === ordered.length ? ordered.map((id, index) => [id, index]) : [...position],
  );
  const byRank = [...agent].sort((left, right) => rank.get(left.unitId)! - rank.get(right.unitId)!);
  const filesOf = (unit: CoarsenUnit) => new Set(unit.hunkIds.map(pathOf).filter((path): path is string => path !== undefined));
  const isTestUnit = (unit: CoarsenUnit) => {
    const files = filesOf(unit);
    return files.size > 0 && [...files].every(isTestPath);
  };
  const stemMatches = (test: CoarsenUnit, target: CoarsenUnit) => {
    const stems = new Set([...filesOf(target)].map(pathStem));
    return [...filesOf(test)].filter((path) => stems.has(pathStem(path))).length;
  };
  const into = new Map<string, string>();
  const live = (unit: CoarsenUnit) => !into.has(unit.unitId);
  const at = (unit: CoarsenUnit) => `units[${units.indexOf(unit)}]`;
  // Highest score first; ties go to the unit read first.
  const pick = (candidates: CoarsenUnit[], score: (unit: CoarsenUnit) => number) =>
    [...candidates].sort((left, right) => score(right) - score(left) || rank.get(left.unitId)! - rank.get(right.unitId)!)[0];

  // Where a merged unit's links end up: following earlier merges.
  const resolve = (id: string): string => {
    let current = id;
    while (into.has(current)) current = into.get(current)!;
    return current;
  };
  /**
   * A target keeps the reading order valid (!220 review): every other unit the
   * merged one depends on is read before the target, and every unit depending
   * on the merged one is read after it. Otherwise V17 would drop the link as
   * backward, or the merge would close a cycle.
   */
  const safe = (from: CoarsenUnit, target: CoarsenUnit) => {
    const at = rank.get(target.unitId)!;
    const upstream = (from.dependsOn ?? []).map(resolve).filter((id) => id !== target.unitId && rank.has(id));
    const downstream = byRank.filter((unit) => live(unit) && unit !== from && unit !== target && unit.dependsOn?.some((id) => resolve(id) === from.unitId));
    return upstream.every((id) => rank.get(id)! < at) && downstream.every((unit) => rank.get(unit.unitId)! > at);
  };
  const merge = (from: CoarsenUnit, target: CoarsenUnit, kind: AbsorbedUnit["kind"]) => {
    target.hunkIds.push(...from.hunkIds);
    if (from.fileIds?.length) target.fileIds = [...new Set([...(target.fileIds ?? []), ...from.fileIds])];
    if (from.role && (!target.role || ROLE_WEIGHT[from.role] > ROLE_WEIGHT[target.role])) target.role = from.role;
    target.keyLines = [...target.keyLines, ...from.keyLines].slice(0, MAX_KEY_LINES);
    const deps = [...(target.dependsOn ?? []), ...(from.dependsOn ?? [])].filter((id) => id !== target.unitId && id !== from.unitId);
    if (deps.length) target.dependsOn = [...new Set(deps)];
    target.absorbed = [
      ...(target.absorbed ?? []),
      { unitId: from.unitId, title: from.title, kind, hunkIds: [...from.hunkIds], summary: plainText(from.narrative.briefed) },
      ...(from.absorbed ?? []),
    ];
    into.set(from.unitId, target.unitId);
  };

  // V21.test_fold: a unit of only tests goes to the unit it verifies — one it depends on, else one sharing a file stem.
  for (const test of byRank) {
    if (!live(test) || !isTestUnit(test) || carriesFinding(test)) continue;
    const candidates = byRank.filter((unit) => unit !== test && live(unit) && !isTestUnit(unit) && safe(test, unit));
    const upstream = candidates.filter((unit) => test.dependsOn?.includes(unit.unitId));
    const target = upstream.length
      ? pick(upstream, (unit) => stemMatches(test, unit))
      : pick(candidates.filter((unit) => stemMatches(test, unit) > 0), (unit) => stemMatches(test, unit));
    if (!target) continue;
    sink.repair("V21.test_fold", at(test), `单元 ${test.unitId}「${test.title}」只有测试，已并入它验证的单元 ${target.unitId}「${target.title}」。`);
    merge(test, target, "test");
  }

  // V21.serve_fold: wiring / mechanical with nothing to judge goes to the decision it serves — one it depends on,
  // else one that depends on it, else one sharing its files; core units are preferred, then shared files.
  const sharedFiles = (left: CoarsenUnit, right: CoarsenUnit) => {
    const files = filesOf(right);
    return [...filesOf(left)].filter((path) => files.has(path)).length;
  };
  for (const serving of byRank) {
    if (!live(serving) || (serving.role !== "wiring" && serving.role !== "mechanical") || isTestUnit(serving) || carriesFinding(serving)) continue;
    // A finding stays its own unit (§18.13.9): it takes tests as evidence, never unrelated wiring.
    const candidates = byRank.filter((unit) => unit !== serving && live(unit) && !isTestUnit(unit) && !carriesFinding(unit) && safe(serving, unit));
    const score = (unit: CoarsenUnit) => (unit.role === "core" ? 1000 : 0) + sharedFiles(serving, unit);
    const upstream = candidates.filter((unit) => serving.dependsOn?.includes(unit.unitId));
    const downstream = candidates.filter((unit) => unit.dependsOn?.includes(serving.unitId));
    const sharing = candidates.filter((unit) => sharedFiles(serving, unit) > 0);
    const target = pick(upstream.length ? upstream : downstream.length ? downstream : sharing, score);
    if (!target) continue;
    sink.repair(
      "V21.serve_fold",
      at(serving),
      `单元 ${serving.unitId}「${serving.title}」是没有需要判断之处的${serving.role === "wiring" ? "接线" : "机械"}改动，已并入它服务的单元 ${target.unitId}「${target.title}」。`,
    );
    merge(serving, target, "serve");
  }

  if (into.size === 0) return readingOrder;
  const finalTarget = (id: string): string => {
    let current = id;
    while (into.has(current)) current = into.get(current)!;
    return current;
  };
  for (let index = units.length - 1; index >= 0; index -= 1) {
    if (into.has(units[index]!.unitId)) units.splice(index, 1);
  }
  for (const unit of units) {
    if (!unit.dependsOn) continue;
    const deps = [...new Set(unit.dependsOn.map(finalTarget))].filter((id) => id !== unit.unitId);
    if (deps.length) unit.dependsOn = deps;
    else delete unit.dependsOn;
  }
  return readingOrder?.filter((id) => !into.has(id));
}
