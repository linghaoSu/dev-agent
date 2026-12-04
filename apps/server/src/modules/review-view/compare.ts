import {
  REVIEW_UNIT_COVER_MIN_RATIO,
  REVIEW_UNIT_MATCH_MIN_SIMILARITY,
  REVIEW_VIEW_RANGE_DIFF_MAX_LINES,
  hunkLines,
  type DiffFile,
  type DiffSnapshot,
  type NormalizedReviewView,
  type NormalizedUnit,
  type ReviewUnitMatch,
  type ReviewViewRangeDiff,
  type ReviewViewRangeDiffFile,
  type ReviewViewRangeDiffLine,
  type ReviewViewStructuralDiff,
  type ReviewViewUnitChangeKind,
  type ReviewViewUnitDiff,
  type ReviewViewUnitFieldChange,
  type ReviewViewUnitRef,
  type ReviewViewVersion,
} from "@ci-agent/shared";

import type { ReviewViewRecord } from "../../store.ts";

/**
 * Version comparison of the review view (docs/design/review-view-design.md
 * §15.3), all server-side and free of tokens:
 *
 *   - `matchedPrevious` (§15.3.1): which unit of the baseline view a
 *     re-organized unit corresponds to, by the overlap of their changed lines;
 *   - the structural difference between two stored views (§15.3.4): units
 *     added, removed, merged, split, and what changed on the ones that pair;
 *   - the range-diff (§15.3.4): the two DiffSnapshots compared patch to
 *     patch, never `git diff old new`, so a rebase brings nothing in.
 *
 * A unit's signature is the multiset of its non-blank added and deleted lines
 * as `(path, add | del, text with whitespace collapsed)`. Hunk ids are not
 * comparable across `(baseSha, headSha)` pairs, the lines are.
 */

export type LineSignature = Map<string, number>;

/** The view and snapshot a comparison reads; a `ReviewViewRecord` fits. */
export interface ComparableView {
  id: string;
  headSha: string;
  view: NormalizedReviewView;
  diff: DiffSnapshot;
}

export function comparableView(record: ReviewViewRecord): ComparableView | undefined {
  return record.view && record.diff
    ? { id: record.id, headSha: record.headSha, view: record.view, diff: record.diff }
    : undefined;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function filePath(file: Pick<DiffFile, "newPath" | "oldPath">): string {
  return file.newPath ?? file.oldPath ?? "";
}

function hunkFiles(diff: DiffSnapshot): Map<string, { file: DiffFile; hunk: DiffFile["hunks"][number] }> {
  const index = new Map<string, { file: DiffFile; hunk: DiffFile["hunks"][number] }>();
  for (const file of diff.files) {
    for (const hunk of file.hunks) {
      index.set(hunk.hunkId, { file, hunk });
    }
  }
  return index;
}

/** §15.3.1: the multiset of a unit's non-blank changed lines. */
export function unitLineSignature(
  unit: Pick<NormalizedUnit, "hunkIds">,
  hunks: ReturnType<typeof hunkFiles>,
): LineSignature {
  const signature: LineSignature = new Map();
  for (const hunkId of unit.hunkIds) {
    const found = hunks.get(hunkId);
    if (!found) continue;
    const path = filePath(found.file);
    for (const line of hunkLines(found.hunk)) {
      if (line.kind === "context") continue;
      const text = collapse(line.text);
      if (!text) continue;
      const key = `${path}\u0000${line.kind}\u0000${text}`;
      signature.set(key, (signature.get(key) ?? 0) + 1);
    }
  }
  return signature;
}

function signatureSize(signature: LineSignature): number {
  let size = 0;
  for (const count of signature.values()) size += count;
  return size;
}

function intersectionSize(left: LineSignature, right: LineSignature): number {
  let shared = 0;
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  for (const [key, count] of small) {
    shared += Math.min(count, large.get(key) ?? 0);
  }
  return shared;
}

/** Intersection over union of two multisets; 0 when both are empty. */
export function jaccard(left: LineSignature, right: LineSignature): number {
  const shared = intersectionSize(left, right);
  const union = signatureSize(left) + signatureSize(right) - shared;
  return union > 0 ? shared / union : 0;
}

/** The share of `covered`'s lines that `by` also has; 0 for an empty `covered`. */
export function coverage(covered: LineSignature, by: LineSignature): number {
  const size = signatureSize(covered);
  return size > 0 ? intersectionSize(covered, by) / size : 0;
}

interface SignedUnit {
  unit: NormalizedUnit;
  signature: LineSignature;
}

function signUnits(view: Pick<ComparableView, "view" | "diff">): SignedUnit[] {
  const hunks = hunkFiles(view.diff);
  return view.view.units
    // A pending placeholder stands for a group not organized yet: nothing to pair.
    .filter((unit) => !unit.placeholder)
    .map((unit) => ({ unit, signature: unitLineSignature(unit, hunks) }));
}

/** The most similar unit of `candidates` at or above `REVIEW_UNIT_MATCH_MIN_SIMILARITY`; ties go to the earlier one. */
function bestMatch(signature: LineSignature, candidates: SignedUnit[]): { unitId: string; similarity: number } | undefined {
  let best: { unitId: string; similarity: number } | undefined;
  for (const candidate of candidates) {
    const similarity = jaccard(signature, candidate.signature);
    if (similarity >= REVIEW_UNIT_MATCH_MIN_SIMILARITY && (!best || similarity > best.similarity)) {
      best = { unitId: candidate.unit.unitId, similarity };
    }
  }
  return best;
}

function roundSimilarity(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * §15.3.1: writes `matchedPrevious` on every unit of `content` that was
 * organized again (no `carriedFrom`) and has a counterpart in `baseline`.
 * Any value already there is replaced: only the server's own pairing counts.
 */
export function markMatchedPrevious(
  content: NormalizedReviewView,
  diff: DiffSnapshot,
  baseline: ComparableView,
): NormalizedReviewView {
  const previous = signUnits(baseline);
  const hunks = hunkFiles(diff);
  return {
    ...content,
    units: content.units.map((unit) => {
      const { matchedPrevious: _dropped, ...rest } = unit;
      if (unit.carriedFrom || unit.placeholder) {
        return rest;
      }
      const match = bestMatch(unitLineSignature(unit, hunks), previous);
      return match
        ? {
          ...rest,
          matchedPrevious: {
            viewId: baseline.id,
            headSha: baseline.headSha,
            unitId: match.unitId,
            similarity: roundSimilarity(match.similarity),
          } satisfies ReviewUnitMatch,
        }
        : rest;
    }),
  };
}

// ---------------------------------------------------------------------------
// §15.3.4 Structural difference
// ---------------------------------------------------------------------------

export function unitRef(unit: NormalizedUnit): ReviewViewUnitRef {
  return {
    unitId: unit.unitId,
    groupId: unit.groupId,
    title: unit.title,
    tier: unit.tier,
    ...(unit.role ? { role: unit.role } : {}),
    verdict: unit.suggestion.verdict,
    ...(unit.selfAssessment ? { selfAssessment: unit.selfAssessment.level } : {}),
  };
}

function criteriaSummary(unit: NormalizedUnit): string {
  return (unit.criteria?.items ?? []).map((item) => `${item.text}：${item.status}`).join("；");
}

function risksSummary(unit: NormalizedUnit): string {
  return (unit.risks ?? []).map((risk) => risk.kind).sort().join("、");
}

function fieldChanges(from: NormalizedUnit, to: NormalizedUnit): ReviewViewUnitFieldChange[] {
  const pairs: Array<[ReviewViewUnitFieldChange["field"], string, string]> = [
    ["title", from.title, to.title],
    // §18.12.4: the self-assessment replaces the tier, which old views set to
    // agentic / suggested and new ones always to human — comparing it would
    // report a change for every unit across that line. "" = not assessed.
    ["selfAssessment", from.selfAssessment?.level ?? "", to.selfAssessment?.level ?? ""],
    ["role", from.role ?? "", to.role ?? ""],
    ["verdict", from.suggestion.verdict, to.suggestion.verdict],
    ["criteria", criteriaSummary(from), criteriaSummary(to)],
    ["risks", risksSummary(from), risksSummary(to)],
  ];
  return pairs
    .filter(([, before, after]) => before !== after)
    .map(([field, before, after]) => ({ field, before, after }));
}

/**
 * The newer view's own pairing, when it points at `fromId`: `carriedFrom` and
 * `matchedPrevious` were computed against the baseline at normalization, so
 * they answer the comparison with that baseline exactly. Undefined when the
 * view paired against another view (or none), and the pairing must be
 * computed for this pair of versions instead (!176 review: never chain
 * through an intermediate version).
 */
function storedPairing(to: NormalizedReviewView, fromId: string): Map<string, { unitId: string; similarity: number; via: "carried" | "matched" }> | undefined {
  const pairs = new Map<string, { unitId: string; similarity: number; via: "carried" | "matched" }>();
  let pointsAtFrom = false;
  let pointsElsewhere = false;
  for (const unit of to.units) {
    const pointer = unit.carriedFrom ?? unit.matchedPrevious;
    if (!pointer) continue;
    if (pointer.viewId !== fromId) {
      pointsElsewhere = true;
      continue;
    }
    pointsAtFrom = true;
    pairs.set(unit.unitId, unit.carriedFrom
      ? { unitId: unit.carriedFrom.unitId, similarity: 1, via: "carried" }
      : { unitId: unit.matchedPrevious!.unitId, similarity: unit.matchedPrevious!.similarity, via: "matched" });
  }
  return pointsAtFrom && !pointsElsewhere ? pairs : undefined;
}

/** §15.3.4: how `to`'s units relate to `from`'s. */
export function structuralDiff(from: ComparableView, to: ComparableView): ReviewViewStructuralDiff {
  const fromUnits = signUnits(from);
  const toUnits = signUnits(to);
  const fromById = new Map(fromUnits.map((entry) => [entry.unit.unitId, entry]));
  const stored = storedPairing(to.view, from.id);

  const units: ReviewViewUnitDiff[] = [];
  const pairedFrom = new Set<string>();
  for (const entry of toUnits) {
    const pair = stored
      ? stored.get(entry.unit.unitId)
      : (() => {
        const match = bestMatch(entry.signature, fromUnits);
        return match ? { ...match, via: "computed" as const } : undefined;
      })();
    const previous = pair ? fromById.get(pair.unitId) : undefined;
    if (!pair || !previous) {
      units.push({ kind: "added", to: unitRef(entry.unit) });
      continue;
    }
    pairedFrom.add(previous.unit.unitId);
    const changes = fieldChanges(previous.unit, entry.unit);
    units.push({
      kind: changes.length > 0 ? "changed" : "unchanged",
      from: unitRef(previous.unit),
      to: unitRef(entry.unit),
      similarity: roundSimilarity(pair.similarity),
      via: pair.via,
      ...(changes.length > 0 ? { changes } : {}),
    });
  }

  // Coverage between every pair, for splits, merges and the older units left over.
  const coveredBy = new Map<string, string[]>(); // from unit → to units covering it
  for (const previous of fromUnits) {
    const covering = toUnits
      .filter((entry) => coverage(previous.signature, entry.signature) >= REVIEW_UNIT_COVER_MIN_RATIO)
      .map((entry) => entry.unit.unitId);
    coveredBy.set(previous.unit.unitId, covering);
  }
  for (const previous of fromUnits) {
    if (pairedFrom.has(previous.unit.unitId)) continue;
    const into = coveredBy.get(previous.unit.unitId) ?? [];
    units.push(into.length > 0
      ? { kind: "merged", from: unitRef(previous.unit), into }
      : { kind: "removed", from: unitRef(previous.unit) });
  }

  const splits = fromUnits
    .map((previous) => ({ fromUnitId: previous.unit.unitId, toUnitIds: coveredBy.get(previous.unit.unitId) ?? [] }))
    .filter((split) => split.toUnitIds.length > 1);
  const merges = toUnits
    .map((entry) => ({
      toUnitId: entry.unit.unitId,
      fromUnitIds: fromUnits
        .filter((previous) => (coveredBy.get(previous.unit.unitId) ?? []).includes(entry.unit.unitId))
        .map((previous) => previous.unit.unitId),
    }))
    .filter((merge) => merge.fromUnitIds.length > 1);

  const counts: Record<ReviewViewUnitChangeKind, number> = { unchanged: 0, changed: 0, added: 0, removed: 0, merged: 0 };
  for (const unit of units) counts[unit.kind] += 1;
  return { matchSource: stored ? "stored" : "computed", units, splits, merges, counts };
}

// ---------------------------------------------------------------------------
// §15.3.4 Range-diff
// ---------------------------------------------------------------------------

function patchLines(file: DiffFile): Map<string, number> {
  const lines = new Map<string, number>();
  for (const hunk of file.hunks) {
    for (const line of hunkLines(hunk)) {
      if (line.kind === "context") continue;
      const key = `${line.kind}\u0000${line.text}`;
      lines.set(key, (lines.get(key) ?? 0) + 1);
    }
  }
  return lines;
}

function lineOf(key: string, count: number): ReviewViewRangeDiffLine {
  const separator = key.indexOf("\u0000");
  return { kind: key.slice(0, separator) as "add" | "del", text: key.slice(separator + 1), count };
}

function capLines(lines: ReviewViewRangeDiffLine[]): { lines: ReviewViewRangeDiffLine[]; omitted: boolean } {
  return lines.length > REVIEW_VIEW_RANGE_DIFF_MAX_LINES
    ? { lines: lines.slice(0, REVIEW_VIEW_RANGE_DIFF_MAX_LINES), omitted: true }
    : { lines, omitted: false };
}

function sumCounts(lines: ReviewViewRangeDiffLine[]): number {
  return lines.reduce((sum, line) => sum + line.count, 0);
}

/** Files matched by path: the newer path, else (for a deleted file) the older one. */
function filesByPath(diff: DiffSnapshot): Map<string, DiffFile> {
  return new Map(diff.files.map((file) => [filePath(file), file]));
}

/**
 * §15.3.4: per file, the patch lines the newer version adds and the ones it
 * takes back, from the two stored snapshots alone. No repository access, so
 * the result is the same before and after a rebase: only the MR's own patch
 * is compared, whatever happened on the target branch.
 */
export function rangeDiff(from: DiffSnapshot, to: DiffSnapshot): ReviewViewRangeDiff {
  const older = filesByPath(from);
  const newer = filesByPath(to);
  const files: ReviewViewRangeDiffFile[] = [];
  let unchangedFiles = 0;
  const paths = [...new Set([...newer.keys(), ...older.keys()])].sort();
  for (const path of paths) {
    const before = older.get(path);
    const after = newer.get(path);
    const beforeLines = before ? patchLines(before) : new Map<string, number>();
    const afterLines = after ? patchLines(after) : new Map<string, number>();
    const added: ReviewViewRangeDiffLine[] = [];
    const reverted: ReviewViewRangeDiffLine[] = [];
    for (const key of new Set([...afterLines.keys(), ...beforeLines.keys()])) {
      const delta = (afterLines.get(key) ?? 0) - (beforeLines.get(key) ?? 0);
      if (delta > 0) added.push(lineOf(key, delta));
      else if (delta < 0) reverted.push(lineOf(key, -delta));
    }
    const binary = Boolean(before?.binary || after?.binary);
    const truncated = Boolean(before?.truncated || after?.truncated);
    const sameShape = before && after && before.change === after.change && before.oldPath === after.oldPath && before.binary === after.binary;
    const lineDelta = added.length > 0 || reverted.length > 0;
    // A binary file has no lines in either snapshot and a truncated one only
    // part of them: equal kept lines prove nothing there. Different counts do.
    const incomplete = binary || truncated;
    const countsDiffer = Boolean(before && after && (before.additions !== after.additions || before.deletions !== after.deletions));
    if (before && after && !lineDelta && sameShape && !incomplete) {
      unchangedFiles += 1;
      continue;
    }
    const cappedAdded = capLines(added);
    const cappedReverted = capLines(reverted);
    files.push({
      path,
      ...(after?.oldPath && after.oldPath !== path ? { oldPath: after.oldPath } : {}),
      status: !before
        ? "added_to_mr"
        : !after
          ? "removed_from_mr"
          : lineDelta || countsDiffer || !sameShape
            ? "changed"
            : "undetermined",
      ...(before ? { fromFileId: before.fileId } : {}),
      ...(after ? { toFileId: after.fileId } : {}),
      added: cappedAdded.lines,
      reverted: cappedReverted.lines,
      addedLines: sumCounts(added),
      revertedLines: sumCounts(reverted),
      ...(cappedAdded.omitted || cappedReverted.omitted ? { linesOmitted: true as const } : {}),
      ...(truncated ? { truncated: true as const } : {}),
      ...(binary ? { binary: true as const } : {}),
    });
  }
  return { files, unchangedFiles };
}

// ---------------------------------------------------------------------------
// §15.3.3 Versions
// ---------------------------------------------------------------------------

/**
 * The versions of the given views, by generation then version, numbered 1, 2,
 * 3… by `createdAt` within each generation (§15.3.3, §18.3.2). A regenerate
 * rewrites its own row and a tombstone keeps its row, so numbers never shift.
 * `views` may come in any order and may span generations.
 */
export function reviewViewVersions(views: readonly ReviewViewRecord[]): ReviewViewVersion[] {
  const ordered = [...views].sort((left, right) =>
    left.generation - right.generation || left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)
  );
  const newest = new Map(ordered.map((view) => [view.generation, view.id]));
  let generation: number | undefined;
  let version = 0;
  return ordered.map((view) => {
    version = view.generation === generation ? version + 1 : 1;
    generation = view.generation;
    return {
      id: view.id,
      version,
      generation: view.generation,
      headSha: view.headSha,
      status: view.status,
      createdAt: view.createdAt,
      readyAt: view.readyAt ?? null,
      units: view.stats && view.stats.units > 0 ? view.stats.units : view.view ? view.view.units.length : null,
      current: view.id === newest.get(view.generation),
      expired: view.status === "EXPIRED",
      closedAt: view.closedAt ?? null,
    };
  });
}
