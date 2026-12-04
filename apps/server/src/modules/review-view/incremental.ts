import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { posix as pathPosix } from "node:path";
import { promisify } from "node:util";

import type {
  DiffSnapshot,
  NormalizedReviewView,
  NormalizedUnit,
  ReviewUnitCarriedFrom,
  ValidationIssue,
  VerifiedEvidence,
} from "@ci-agent/shared";
import { hunkLines } from "@ci-agent/shared";

import type { ReviewViewBudget } from "./batch.ts";
import type { RawReviewView } from "./schema.ts";

/**
 * §16.3 incremental recompute (docs/design/review-view-design.md): which
 * parts of the last READY view of the lifecycle (the baseline) can be carried
 * to a new head, and which hunks have to be organized again.
 *
 * Everything here is pure except `gitLineMapper`. A carried unit leaves this
 * module in the agent's answer form, its hunk ids, line numbers and finding
 * indexes already translated to the new head; the caller runs it through
 * `normalizeReviewView` like any agent answer, so evidence is verified again
 * on the new head and anchors are checked again (V4, V7).
 */

const execFileAsync = promisify(execFileCallback);

type RawUnit = RawReviewView["units"][number];
type RawEvidence = RawReviewView["evidence"][number];

// ---------------------------------------------------------------------------
// Hunk fingerprints
// ---------------------------------------------------------------------------

/** Path plus the added and deleted lines (kind and text without trailing whitespace); no context, no line numbers. */
export function hunkFingerprint(path: string, hunk: Parameters<typeof hunkLines>[0]): string {
  const hash = createHash("sha1").update(path).update("\0");
  for (const line of hunkLines(hunk)) {
    if (line.kind === "context") continue;
    hash.update(line.kind === "add" ? "+" : "-").update(line.text.replace(/\s+$/u, "")).update("\n");
  }
  return hash.digest("hex");
}

export interface CodeHunkInfo {
  hunkId: string;
  fileId: string;
  path: string;
  newPath: string | null;
  newStart: number;
  newLines: number;
  changedLines: number;
  fingerprint: string;
}

/** Non-generated hunks in diff order, with their fingerprints. */
export function codeHunkInfos(diff: DiffSnapshot): CodeHunkInfo[] {
  return diff.files
    .filter((file) => !file.generated)
    .flatMap((file) => {
      const path = file.newPath ?? file.oldPath ?? file.fileId;
      return file.hunks.map((hunk) => ({
        hunkId: hunk.hunkId,
        fileId: file.fileId,
        path,
        newPath: file.newPath,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        changedLines: hunkLines(hunk).filter((line) => line.kind !== "context").length,
        fingerprint: hunkFingerprint(path, hunk),
      }));
    });
}

/**
 * Pairs baseline hunks with new hunks of the same fingerprint, in order, one
 * to one: a snippet repeated in a file pairs as often as it appears on both
 * sides, never more. Returns baseline hunkId → new hunkId.
 */
export function matchHunks(baseline: CodeHunkInfo[], current: CodeHunkInfo[]): Map<string, string> {
  const pool = new Map<string, string[]>();
  for (const hunk of current) {
    pool.set(hunk.fingerprint, [...(pool.get(hunk.fingerprint) ?? []), hunk.hunkId]);
  }
  const matched = new Map<string, string>();
  for (const hunk of baseline) {
    const candidates = pool.get(hunk.fingerprint);
    const next = candidates?.shift();
    if (next !== undefined) {
      matched.set(hunk.hunkId, next);
    }
  }
  return matched;
}

// ---------------------------------------------------------------------------
// Line mapping between the baseline head and the new head
// ---------------------------------------------------------------------------

/** A line on the baseline head → the same line on the new head, or undefined when it changed or its file is gone. */
export interface LineMapper {
  mapLine(path: string, line: number): { path: string; line: number } | undefined;
  /** The file's path on the new head; undefined when it was deleted or became binary. */
  mapPath(path: string): string | undefined;
}

interface ZeroContextHunk {
  oldStart: number;
  oldLines: number;
  newLines: number;
}

/**
 * Builds the mapper from `git diff -U0 --find-renames <from> <to>` output.
 * Lines outside every hunk shift by the lines added and removed before them;
 * lines inside a hunk's old range have no counterpart.
 */
export function parseLineMapping(diffText: string): LineMapper {
  const hunks = new Map<string, ZeroContextHunk[]>();
  const renamed = new Map<string, string>();
  const gone = new Set<string>();
  let oldPath: string | undefined;
  let newPath: string | undefined;
  let renameFrom: string | undefined;
  const finishFile = () => {
    oldPath = undefined;
    newPath = undefined;
    renameFrom = undefined;
  };
  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      finishFile();
    } else if (line.startsWith("rename from ")) {
      renameFrom = unquotePath(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      if (renameFrom !== undefined) {
        renamed.set(renameFrom, unquotePath(line.slice("rename to ".length)));
      }
    } else if (line.startsWith("--- ")) {
      const value = line.slice(4);
      oldPath = value === "/dev/null" ? undefined : stripPrefix(unquotePath(value), "a/");
    } else if (line.startsWith("+++ ")) {
      const value = line.slice(4);
      newPath = value === "/dev/null" ? undefined : stripPrefix(unquotePath(value), "b/");
      if (oldPath !== undefined && newPath === undefined) {
        gone.add(oldPath);
      }
    } else if (line.startsWith("Binary files ")) {
      const match = /^Binary files (?:a\/(.+)|\/dev\/null) and /u.exec(line);
      if (match?.[1]) gone.add(match[1]);
    } else if (line.startsWith("@@ ") && oldPath !== undefined) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
      if (match) {
        hunks.set(oldPath, [...(hunks.get(oldPath) ?? []), {
          oldStart: Number(match[1]),
          oldLines: match[2] === undefined ? 1 : Number(match[2]),
          newLines: match[4] === undefined ? 1 : Number(match[4]),
        }]);
      }
    }
  }
  const mapPath = (path: string): string | undefined => (gone.has(path) ? undefined : renamed.get(path) ?? path);
  return {
    mapPath,
    mapLine(path, line) {
      const target = mapPath(path);
      if (target === undefined || !Number.isInteger(line) || line < 1) {
        return undefined;
      }
      let offset = 0;
      for (const hunk of hunks.get(path) ?? []) {
        if (hunk.oldLines === 0) {
          // An insertion after line `oldStart` moves every later line down.
          if (hunk.oldStart < line) offset += hunk.newLines;
          continue;
        }
        const last = hunk.oldStart + hunk.oldLines - 1;
        if (line >= hunk.oldStart && line <= last) {
          return undefined;
        }
        if (last < line) offset += hunk.newLines - hunk.oldLines;
      }
      return { path: target, line: line + offset };
    },
  };
}

function stripPrefix(value: string, prefix: string): string {
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

/** Git quotes a path with special characters as a C string; enough of it is undone for the common escapes. */
function unquotePath(value: string): string {
  const trimmed = value.replace(/\t.*$/u, "");
  if (!trimmed.startsWith("\"") || !trimmed.endsWith("\"")) {
    return trimmed;
  }
  return trimmed.slice(1, -1).replace(/\\(["\\tn])/gu, (_match, char: string) => (char === "t" ? "\t" : char === "n" ? "\n" : char));
}

/** `git diff -U0` between the two heads in the lifecycle workspace; throws when either commit is missing. */
export async function gitLineMapper(cwd: string, fromSha: string, toSha: string): Promise<LineMapper> {
  const { stdout } = await execFileAsync(
    "git",
    [
      "-c", "core.quotePath=false",
      "diff", "-U0", "--no-color", "--no-ext-diff", "--find-renames",
      "--src-prefix=a/", "--dst-prefix=b/",
      fromSha, toSha, "--",
    ],
    { cwd, maxBuffer: 256 * 1024 * 1024, timeout: 60_000 },
  );
  return parseLineMapping(stdout);
}

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

/** One review comment, as much as matching needs. */
export interface IncrementalFinding {
  category?: string;
  severity?: string;
  title?: string;
  location?: { path: string; line: number };
}

function findingKey(finding: IncrementalFinding): string {
  return JSON.stringify([finding.category ?? "", finding.severity ?? "", finding.title ?? "", finding.location?.path ?? ""]);
}

/** Baseline finding index → new finding index, matched by category, severity, title and file, each new finding at most once. */
export function matchFindings(baseline: IncrementalFinding[], current: IncrementalFinding[]): Map<number, number> {
  const pool = new Map<string, number[]>();
  current.forEach((finding, index) => {
    const key = findingKey(finding);
    pool.set(key, [...(pool.get(key) ?? []), index]);
  });
  const matched = new Map<number, number>();
  baseline.forEach((finding, index) => {
    const next = pool.get(findingKey(finding))?.shift();
    if (next !== undefined) matched.set(index, next);
  });
  return matched;
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

export interface IncrementalBaseline {
  viewId: string;
  headSha: string;
  schemaVersion: number;
  diff: DiffSnapshot;
  view: NormalizedReviewView;
  /** The baseline review's findings, in its order; empty when its logs are gone. */
  findings: IncrementalFinding[];
}

/** A carried unit in answer form, plus where it came from. */
export interface CarriedUnitPlan {
  /** Its id in the carried answer: "k.<id without the group prefix>". */
  unitId: string;
  carriedFrom: ReviewUnitCarriedFrom;
  /** New hunk ids. */
  hunkIds: string[];
}

export interface IncrementalGroupPlan {
  /** The baseline group's id. */
  baselineGroupId: string;
  /** §18.13.2: the baseline group's dependsOn, by baseline group ids. */
  dependsOn?: string[];
  title: string;
  summary: string;
  synthetic?: true;
  /** Every new hunk of the group, carried or not, in diff order. */
  hunkIds: string[];
  carriedUnits: CarriedUnitPlan[];
  /**
   * The carried units as an agent answer for `normalizeReviewView`, scoped to
   * their hunks. Absent when nothing in the group is carried.
   */
  carriedAnswer?: RawReviewView;
  /** Hunks for this group's unit round, in diff order; empty when the group is carried whole. */
  rerunHunkIds: string[];
}

export interface IncrementalPlan {
  baseline: { viewId: string; headSha: string };
  batch: { title: string; summary: string };
  groups: IncrementalGroupPlan[];
  /** New hunks no baseline group could take: a small planning round files them into new groups. */
  unassignedHunkIds: string[];
  /** `V12.finding_dropped` and the like, recorded on the finished view. */
  repairs: ValidationIssue[];
  totalHunks: number;
  carriedHunks: number;
  carriedUnits: number;
}

export type IncrementalDecision =
  | { kind: "incremental"; plan: IncrementalPlan }
  /** `silent`: nothing to say on the view (no baseline at all, or a regenerate). */
  | { kind: "full"; reason: string; silent?: boolean };

export interface PlanIncrementalInput {
  diff: DiffSnapshot;
  baseline: IncrementalBaseline;
  findings: IncrementalFinding[];
  lineMapper: LineMapper;
  budget: ReviewViewBudget;
  maxChangedRatio: number;
  schemaVersion: number;
}

/**
 * §16.3. Decides between carrying parts of the baseline and recomputing in
 * full, and when carrying, what each group keeps and what it reruns.
 */
export function planIncrementalReviewView(input: PlanIncrementalInput): IncrementalDecision {
  const { diff, baseline } = input;
  if (baseline.schemaVersion !== input.schemaVersion || baseline.view.schemaVersion !== input.schemaVersion) {
    return { kind: "full", reason: `基线视图的 schemaVersion（${baseline.schemaVersion}）与当前（${input.schemaVersion}）不同` };
  }
  const baselineGroups = (baseline.view.groups ?? []).filter((group) => group.hunkCount > 0);
  if (baselineGroups.length === 0) {
    return { kind: "full", reason: "基线视图没有分组" };
  }

  const currentHunks = codeHunkInfos(diff);
  const baselineHunks = codeHunkInfos(baseline.diff);
  const matched = matchHunks(baselineHunks, currentHunks);
  const currentById = new Map(currentHunks.map((hunk) => [hunk.hunkId, hunk]));
  const order = new Map(currentHunks.map((hunk, index) => [hunk.hunkId, index]));
  const baselinePathOf = new Map(baselineHunks.map((hunk) => [hunk.hunkId, hunk.path]));
  const findingMap = matchFindings(baseline.findings, input.findings);
  const matchedNewFindings = new Set(findingMap.values());
  const unitsById = new Map(baseline.view.units.map((unit) => [unit.unitId, unit]));
  const evidenceById = new Map(baseline.view.evidence.map((item) => [item.id, item]));
  const repairs: ValidationIssue[] = [];

  // Which new hunk a new finding sits in: findings the review raised on code a unit holds.
  const findingHunks = new Map<string, number[]>();
  input.findings.forEach((finding, index) => {
    if (!finding.location || matchedNewFindings.has(index)) return;
    const hunk = currentHunks.find((candidate) =>
      candidate.newPath === finding.location!.path &&
      finding.location!.line >= candidate.newStart &&
      finding.location!.line < candidate.newStart + Math.max(candidate.newLines, 1)
    );
    if (hunk) findingHunks.set(hunk.hunkId, [...(findingHunks.get(hunk.hunkId) ?? []), index]);
  });

  const claimed = new Set<string>();
  const groups: IncrementalGroupPlan[] = [];
  // Baseline hunks per group, to file unmatched new hunks by path and directory.
  const groupPaths = new Map<number, string[]>();

  baselineGroups.forEach((group, groupIndex) => {
    const prefix = `${group.groupId}.`;
    const strip = (id: string) => (id.startsWith(prefix) ? id.slice(prefix.length) : id);
    const carriedUnits: CarriedUnitPlan[] = [];
    const rawUnits: RawUnit[] = [];
    const rawEvidence = new Map<string, RawEvidence>();
    const rerun: string[] = [];
    const paths: string[] = [];
    for (const unitId of group.unitIds) {
      const unit = unitsById.get(unitId);
      if (!unit) continue;
      const newHunkIds = unit.hunkIds.map((hunkId) => matched.get(hunkId));
      unit.hunkIds.forEach((hunkId) => {
        const path = baselinePathOf.get(hunkId);
        if (path !== undefined) paths.push(path);
      });
      const present = newHunkIds.filter((hunkId): hunkId is string => hunkId !== undefined);
      present.forEach((hunkId) => claimed.add(hunkId));
      const carried = unit.synthetic || present.length !== unit.hunkIds.length || present.length === 0 ||
          present.some((hunkId) => findingHunks.has(hunkId))
        ? undefined
        : carryUnit(unit, present, {
          strip,
          evidenceById,
          lineMapper: input.lineMapper,
          findingMap,
          onFindingDropped: (index) => repairs.push({
            rule: "V12.finding_dropped",
            path: `units[${unitId}]`,
            message: `沿用单元「${unit.title}」引用的上一版 review 发现 #${index + 1} 本次 review 没有再提，已去掉该引用。`,
          }),
        });
      if (!carried) {
        rerun.push(...present);
        continue;
      }
      rawUnits.push(carried.unit);
      for (const item of carried.evidence) rawEvidence.set(item.id, item);
      carriedUnits.push({
        unitId: carried.unit.unitId,
        carriedFrom: { viewId: baseline.viewId, headSha: baseline.headSha, unitId: unit.unitId },
        hunkIds: present,
      });
    }
    groupPaths.set(groupIndex, paths);
    groups.push({
      baselineGroupId: group.groupId,
      ...(group.dependsOn?.length ? { dependsOn: group.dependsOn } : {}),
      title: group.title,
      summary: group.summary,
      ...(group.synthetic ? { synthetic: true as const } : {}),
      hunkIds: [],
      carriedUnits,
      ...(rawUnits.length > 0
        ? {
          carriedAnswer: {
            schemaVersion: 1 as const,
            batch: { title: group.title, summary: group.summary || group.title },
            units: rawUnits,
            evidence: [...rawEvidence.values()],
            // §15.1.3: the carried units keep the baseline's order among themselves.
            ...(baseline.view.readingOrder
              ? {
                readingOrder: baseline.view.readingOrder
                  .map((unitId) => `k.${strip(unitId)}`)
                  .filter((unitId) => rawUnits.some((unit) => unit.unitId === unitId)),
              }
              : {}),
          },
        }
        : {}),
      rerunHunkIds: rerun,
    });
  });

  // New hunks: the file's group, else the directory's, within one round's budget.
  const unassigned: string[] = [];
  const scopeSize = (hunkIds: string[]) => {
    const files = new Set(hunkIds.map((hunkId) => currentById.get(hunkId)!.fileId));
    const lines = hunkIds.reduce((sum, hunkId) => sum + currentById.get(hunkId)!.changedLines, 0);
    return { files, lines };
  };
  for (const hunk of currentHunks) {
    if (claimed.has(hunk.hunkId)) continue;
    const byFile = pickGroup(groupPaths, (path) => path === hunk.path);
    const target = byFile ?? pickGroup(groupPaths, (path) => pathPosix.dirname(path) === pathPosix.dirname(hunk.path));
    const group = target === undefined ? undefined : groups[target];
    if (group) {
      const size = scopeSize(group.rerunHunkIds);
      const fits = size.lines + hunk.changedLines <= input.budget.maxChangedLines &&
        (size.files.has(hunk.fileId) || size.files.size + 1 <= input.budget.maxFiles);
      if (fits) {
        group.rerunHunkIds.push(hunk.hunkId);
        continue;
      }
    }
    unassigned.push(hunk.hunkId);
  }

  const sortByDiff = (ids: string[]) => ids.sort((left, right) => order.get(left)! - order.get(right)!);
  for (const group of groups) {
    sortByDiff(group.rerunHunkIds);
    group.hunkIds = sortByDiff([...group.carriedUnits.flatMap((unit) => unit.hunkIds), ...group.rerunHunkIds]);
  }
  const kept = groups.filter((group) => group.hunkIds.length > 0);

  const totalHunks = currentHunks.length;
  const carriedHunks = kept.reduce((sum, group) => sum + group.carriedUnits.reduce((n, unit) => n + unit.hunkIds.length, 0), 0);
  const carriedUnits = kept.reduce((sum, group) => sum + group.carriedUnits.length, 0);
  if (carriedUnits === 0) {
    return { kind: "full", reason: "上一版视图没有任何单元可以沿用" };
  }
  const rerunRatio = totalHunks === 0 ? 0 : (totalHunks - carriedHunks) / totalHunks;
  if (rerunRatio > input.maxChangedRatio) {
    return {
      kind: "full",
      reason: `需要重新整理的 hunk 占 ${Math.round(rerunRatio * 100)}%（${totalHunks - carriedHunks}/${totalHunks}），` +
        `超过 ${Math.round(input.maxChangedRatio * 100)}% 的阈值`,
    };
  }
  return {
    kind: "incremental",
    plan: {
      baseline: { viewId: baseline.viewId, headSha: baseline.headSha },
      batch: baseline.view.batch,
      groups: kept,
      unassignedHunkIds: sortByDiff(unassigned),
      repairs,
      totalHunks,
      carriedHunks,
      carriedUnits,
    },
  };
}

/** The group holding most baseline hunks whose path passes `test`; the first such group on a tie. */
function pickGroup(groupPaths: Map<number, string[]>, test: (path: string) => boolean): number | undefined {
  let best: number | undefined;
  let bestCount = 0;
  for (const [index, paths] of groupPaths) {
    const count = paths.filter(test).length;
    if (count > bestCount) {
      best = index;
      bestCount = count;
    }
  }
  return best;
}

interface CarryContext {
  strip(id: string): string;
  evidenceById: Map<string, VerifiedEvidence>;
  lineMapper: LineMapper;
  findingMap: Map<number, number>;
  onFindingDropped(baselineIndex: number): void;
}

/**
 * A baseline unit in answer form on the new head: ids get the carried prefix,
 * hunk ids and every line reference are translated. Undefined when a line it
 * points at changed (the unit must be organized again).
 */
function carryUnit(
  unit: NormalizedUnit,
  hunkIds: string[],
  context: CarryContext,
): { unit: RawUnit; evidence: RawEvidence[] } | undefined {
  const id = (value: string) => `k.${context.strip(value)}`;
  const mapRef = (ref: { path: string; line: number }) => context.lineMapper.mapLine(ref.path, ref.line);
  const mapRange = (path: string, start: number, end: number) => {
    const from = context.lineMapper.mapLine(path, start);
    if (!from || end < start) return undefined;
    // Every line must survive and stay in step: a line replaced, deleted or
    // inserted anywhere inside the range changes what it covers.
    for (let line = start + 1; line <= end; line += 1) {
      const mapped = context.lineMapper.mapLine(path, line);
      if (!mapped || mapped.path !== from.path || mapped.line !== from.line + (line - start)) return undefined;
    }
    return { path: from.path, start: from.line, end: from.line + (end - start) };
  };

  // Evidence first: an unmappable reference rules the unit out.
  const cited = citedEvidenceIds(unit);
  const evidence: RawEvidence[] = [];
  const droppedFindings = new Set<string>();
  for (const evidenceId of cited) {
    const item = context.evidenceById.get(evidenceId);
    if (!item) continue;
    const carried = carryEvidence(item, id(item.id), context, mapRef, mapRange);
    if (carried === "unmappable") return undefined;
    if (carried === "dropped") {
      droppedFindings.add(evidenceId);
      continue;
    }
    evidence.push(carried);
  }

  const keyLines = [];
  for (const keyLine of unit.keyLines) {
    const mapped = mapRef(keyLine);
    if (!mapped) return undefined;
    keyLines.push({ ...keyLine, path: mapped.path, line: mapped.line });
  }
  const conflicts = [];
  for (const conflict of unit.conflicts) {
    const anchor = mapRef(conflict.anchor);
    if (!anchor) return undefined;
    conflicts.push({
      ...conflict,
      conflictId: id(conflict.conflictId),
      anchor,
      sides: conflict.sides.map((side) => ({ ...side, evidenceId: id(side.evidenceId) })) as typeof conflict.sides,
    });
  }
  let flow = unit.flow;
  if (flow?.anchor) {
    const range = mapRange(flow.anchor.path, flow.anchor.startLine, flow.anchor.endLine);
    if (!range) return undefined;
    flow = { ...flow, anchor: { path: range.path, startLine: range.start, endLine: range.end } };
  }

  const ids = (values: string[]) => values.filter((value) => !droppedFindings.has(value)).map(id);
  const segment = (item: { text: string; evidenceId?: string; cites?: string[] }) => {
    const cites = item.cites ? ids(item.cites) : [];
    return {
      text: item.text,
      ...(item.evidenceId !== undefined && !droppedFindings.has(item.evidenceId) ? { evidenceId: id(item.evidenceId) } : {}),
      ...(cites.length ? { cites } : {}),
    };
  };
  const findingIndexes = (values: number[]) =>
    values.flatMap((index) => {
      const mapped = context.findingMap.get(index);
      if (mapped === undefined) {
        context.onFindingDropped(index);
        return [];
      }
      return [mapped];
    });

  // `fileIds` name files of the baseline's snapshot, whose numbering this head does not share.
  const { hunkCount: _hunkCount, groupId: _groupId, synthetic: _synthetic, carriedFrom: _carriedFrom, fileIds: _fileIds, ...rest } = unit;
  const raw = {
    ...rest,
    unitId: id(unit.unitId),
    hunkIds,
    narrative: {
      facts: unit.narrative.facts.map(segment),
      briefed: unit.narrative.briefed.map(segment),
      explained: unit.narrative.explained.map(segment),
      guided: unit.narrative.guided.map(segment),
    },
    ...(flow ? { flow } : {}),
    keyLines,
    ...(unit.criteria
      ? { criteria: { ...unit.criteria, items: unit.criteria.items.map((item) => ({ ...item, evidenceIds: ids(item.evidenceIds) })) } }
      : {}),
    blastRadius: unit.blastRadius.map((item) => ({ ...item, evidenceIds: ids(item.evidenceIds) })),
    conflicts,
    suggestion: {
      verdict: unit.suggestion.verdict,
      items: unit.suggestion.items.map(({ itemId: _itemId, ...item }) => ({
        ...item,
        evidenceIds: ids(item.evidenceIds),
        findingIndexes: findingIndexes(item.findingIndexes),
      })),
      findingIndexes: [],
    },
    // §15: a dependency on a unit that is not carried with this one is dropped by V17.deps.
    ...(unit.dependsOn ? { dependsOn: unit.dependsOn.map(id) } : {}),
    ...(unit.risks ? { risks: unit.risks.map((risk) => ({ ...risk, evidenceIds: ids(risk.evidenceIds) })) } : {}),
    ...(unit.trace ? { trace: { ...unit.trace, evidenceId: id(unit.trace.evidenceId) } } : {}),
    // §18.12: carried as it was, `adjusted` included (kept by the `carried` normalization).
    ...(unit.selfAssessment ? { selfAssessment: { ...unit.selfAssessment, evidenceIds: ids(unit.selfAssessment.evidenceIds) } } : {}),
  };
  return { unit: raw as unknown as RawUnit, evidence };
}

function citedEvidenceIds(unit: NormalizedUnit): string[] {
  const cited = new Set<string>();
  for (const segments of Object.values(unit.narrative)) {
    for (const item of segments) if (item.evidenceId !== undefined) cited.add(item.evidenceId);
  }
  for (const item of unit.criteria?.items ?? []) item.evidenceIds.forEach((value) => cited.add(value));
  for (const item of unit.blastRadius) item.evidenceIds.forEach((value) => cited.add(value));
  for (const conflict of unit.conflicts) conflict.sides.forEach((side) => cited.add(side.evidenceId));
  for (const item of unit.suggestion.items) item.evidenceIds.forEach((value) => cited.add(value));
  for (const segments of Object.values(unit.narrative)) {
    for (const item of segments) item.cites?.forEach((value) => cited.add(value));
  }
  for (const risk of unit.risks ?? []) risk.evidenceIds.forEach((value) => cited.add(value));
  if (unit.trace) cited.add(unit.trace.evidenceId);
  unit.selfAssessment?.evidenceIds.forEach((value) => cited.add(value));
  return [...cited];
}

function carryEvidence(
  item: VerifiedEvidence,
  newId: string,
  context: CarryContext,
  mapRef: (ref: { path: string; line: number }) => { path: string; line: number } | undefined,
  mapRange: (path: string, start: number, end: number) => { path: string; start: number; end: number } | undefined,
): RawEvidence | "unmappable" | "dropped" {
  switch (item.kind) {
    case "source": {
      const range = mapRange(item.path, item.startLine, item.endLine ?? item.startLine);
      if (!range) return "unmappable";
      return {
        id: newId,
        kind: "source",
        label: item.label,
        path: range.path,
        startLine: range.start,
        ...(item.endLine !== undefined ? { endLine: range.end } : {}),
      };
    }
    case "doc": {
      const path = context.lineMapper.mapPath(item.path);
      const at = item.at ? mapRef(item.at) : undefined;
      if (path === undefined || (item.at && !at)) return "unmappable";
      return { id: newId, kind: "doc", label: item.label, path, quote: item.quote, ...(at ? { at } : {}) };
    }
    case "gap": {
      const at = item.at ? mapRef(item.at) : undefined;
      if (item.at && !at) return "unmappable";
      return { id: newId, kind: "gap", label: item.label, description: item.description, ...(at ? { at } : {}) };
    }
    case "graph": {
      const callers = item.callers.map(mapRef);
      if (callers.some((caller) => caller === undefined)) return "unmappable";
      return { id: newId, kind: "graph", label: item.label, symbol: item.symbol, callers: callers as Array<{ path: string; line: number }> };
    }
    case "finding": {
      const index = context.findingMap.get(item.findingIndex);
      if (index === undefined) {
        context.onFindingDropped(item.findingIndex);
        return "dropped";
      }
      return { id: newId, kind: "finding", label: item.label, findingIndex: index };
    }
    case "history":
      return { id: newId, kind: "history", label: item.label, commitSha: item.commitSha, ...(item.quote !== undefined ? { quote: item.quote } : {}) };
    case "ticket":
      return { id: newId, kind: "ticket", label: item.label, issueIid: item.issueIid, quote: item.quote };
    case "run":
      // §18.4.6: a run belongs to the old head's pipeline or task; the unit is organized again.
      return "unmappable";
  }
}

/** Puts `carriedFrom` on the normalized units of a carried answer (ids are kept by the normalizer). */
export function markCarriedUnits(content: NormalizedReviewView, carried: CarriedUnitPlan[]): NormalizedReviewView {
  const byId = new Map(carried.map((unit) => [unit.unitId, unit.carriedFrom]));
  return {
    ...content,
    units: content.units.map((unit) => {
      const from = byId.get(unit.unitId);
      return from ? { ...unit, carriedFrom: { ...from } } : unit;
    }),
  };
}
