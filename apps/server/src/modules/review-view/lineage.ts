import type { DiffSnapshot, ReviewViewLineage, ReviewViewViewerCarry, ReviewViewViewerState } from "@ci-agent/shared";

import { codeHunkInfos, matchHunks, type LineMapper } from "./incremental.ts";
import type { ReviewViewRecord, ReviewViewStore } from "../../store.ts";

/**
 * docs/design/review-view-design.md §19.5.1: a view's hunks against the
 * previous view of its MR (the lineage), and the reader's 已看 carried along
 * a chain of lineages on their first visit to a newer version.
 */

/** §19.5.1 at most this many views back along the chain (lineage hops, kept heads). */
export const REVIEW_VIEW_LINEAGE_MAX_HOPS = 10;

/** A hunk's new-side lines, inclusive; an empty range is the point after `newStart`. */
function newSide(hunk: { newStart: number; newLines: number }): [number, number] {
  return hunk.newLines > 0 ? [hunk.newStart, hunk.newStart + hunk.newLines - 1] : [hunk.newStart, hunk.newStart];
}

/**
 * The previous hunk's new-side range on the current head. Lines inside the
 * changes between the two heads have no counterpart; the range then spans
 * the nearest mapped lines around it, so a rewrite in place still overlaps.
 */
export function mappedRange(mapper: LineMapper, path: string, range: [number, number]): { path: string; range: [number, number] } | undefined {
  const target = mapper.mapPath(path);
  if (target === undefined) return undefined;
  const mapped: number[] = [];
  for (let line = range[0]; line <= range[1]; line += 1) {
    const at = mapper.mapLine(path, line);
    if (at) mapped.push(at.line);
  }
  if (mapped.length > 0) return { path: target, range: [Math.min(...mapped), Math.max(...mapped)] };
  let before: number | undefined;
  for (let line = range[0] - 1; line >= Math.max(1, range[0] - 200) && before === undefined; line -= 1) before = mapper.mapLine(path, line)?.line;
  let after: number | undefined;
  for (let line = range[1] + 1; line <= range[1] + 200 && after === undefined; line += 1) after = mapper.mapLine(path, line)?.line;
  if (before === undefined && after === undefined) return { path: target, range: [1, Number.MAX_SAFE_INTEGER] };
  return { path: target, range: [before === undefined ? 1 : before + 1, after === undefined ? Number.MAX_SAFE_INTEGER : Math.max(after - 1, (before ?? 0) + 1)] };
}

/**
 * §19.5.1 this view's lineage against `previous`: same-content hunks by
 * fingerprint, and for the others the previous hunks they overlap on the new
 * side (through `mapper`, previous head → this head). Without a mapper (the
 * previous head is gone, e.g. force-pushed) only `same` is filled. Generated
 * files take no part.
 */
export function computeReviewViewLineage(
  current: DiffSnapshot,
  previous: { viewId: string; diff: DiffSnapshot },
  mapper: LineMapper | undefined,
): ReviewViewLineage {
  const before = codeHunkInfos(previous.diff);
  const now = codeHunkInfos(current);
  const pairs = matchHunks(before, now);
  const same: Record<string, string> = {};
  for (const [previousHunkId, currentHunkId] of pairs) same[currentHunkId] = previousHunkId;
  const changedFrom: Record<string, string[]> = {};
  if (mapper) {
    const regions = before
      .filter((hunk) => hunk.newPath !== null)
      .map((hunk) => ({ hunkId: hunk.hunkId, mapped: mappedRange(mapper, hunk.newPath!, newSide(hunk)) }))
      .filter((entry): entry is { hunkId: string; mapped: { path: string; range: [number, number] } } => entry.mapped !== undefined);
    for (const hunk of now) {
      if (same[hunk.hunkId] || hunk.newPath === null) continue;
      const [start, end] = newSide(hunk);
      const overlapping = regions
        .filter(({ mapped }) => mapped.path === hunk.newPath && mapped.range[0] <= end && start <= mapped.range[1])
        .map(({ hunkId }) => hunkId);
      if (overlapping.length > 0) changedFrom[hunk.hunkId] = overlapping;
    }
  }
  const heads = [previous.diff.headSha, ...(previous.diff.lineage?.heads ?? [])].slice(0, REVIEW_VIEW_LINEAGE_MAX_HOPS);
  return { fromViewId: previous.viewId, fromHeadSha: previous.diff.headSha, same, changedFrom, heads };
}

/** One view of the chain, newest first: its id and lineage (the oldest needs none). */
export interface LineageLink {
  viewId: string;
  headSha: string;
  lineage?: ReviewViewLineage;
}

/**
 * §19.5.1 carries the reader's state on `source` (a view down the chain) to
 * the first view of `chain` (`chain[0]`, newest; each link's lineage points
 * at the next). A hunk keeps 已看 (and its partly seen lines) when it is the
 * same content as a source hunk, all the way down; one whose code changed
 * from a source hunk the reader had seen (in full or in part) is listed in
 * `changedSinceSeen`. Undefined when the chain does not reach `source`.
 */
export function carryViewerState(
  chain: readonly LineageLink[],
  source: { viewId: string; state: Pick<ReviewViewViewerState, "viewedHunkIds" | "seenLines" | "carry"> },
): { state: Required<Pick<ReviewViewViewerState, "viewedHunkIds" | "seenLines">>; carry: ReviewViewViewerCarry } | undefined {
  const end = chain.findIndex((link) => link.viewId === source.viewId);
  if (end <= 0) return undefined;
  // Walk from the source up to chain[0]: for each hunk, the source hunk it is (`same`) and those it touched.
  let sameAt = new Map<string, string>();
  let touchedAt = new Map<string, Set<string>>();
  for (let index = end - 1; index >= 0; index -= 1) {
    const lineage = chain[index]!.lineage;
    if (!lineage || lineage.fromViewId !== chain[index + 1]!.viewId) return undefined;
    const fromSource = index === end - 1;
    const sameOf = (hunkId: string) => (fromSource ? hunkId : sameAt.get(hunkId));
    const touchedOf = (hunkId: string) => (fromSource ? new Set<string>() : (touchedAt.get(hunkId) ?? new Set<string>()));
    const nextSame = new Map<string, string>();
    const nextTouched = new Map<string, Set<string>>();
    for (const [hunkId, previousHunkId] of Object.entries(lineage.same)) {
      const origin = sameOf(previousHunkId);
      if (origin) nextSame.set(hunkId, origin);
      const touched = touchedOf(previousHunkId);
      if (touched.size > 0) nextTouched.set(hunkId, touched);
    }
    for (const [hunkId, previousHunkIds] of Object.entries(lineage.changedFrom)) {
      const touched = new Set<string>();
      for (const previousHunkId of previousHunkIds) {
        const origin = sameOf(previousHunkId);
        if (origin) touched.add(origin);
        for (const earlier of touchedOf(previousHunkId)) touched.add(earlier);
      }
      if (touched.size > 0) nextTouched.set(hunkId, touched);
    }
    sameAt = nextSame;
    touchedAt = nextTouched;
  }
  const viewed = new Set(source.state.viewedHunkIds);
  const partly = source.state.seenLines ?? {};
  const seenAtAll = (hunkId: string) => viewed.has(hunkId) || (partly[hunkId]?.length ?? 0) > 0;
  // A source state that was itself carried may still hold「看过后有改动」the reader has not ticked since:
  // those stay flagged here (unchanged, or rewritten again), and the version they were seen at stays the start.
  const pending = new Set((source.state.carry?.changedSinceSeen ?? []).filter((hunkId) => !viewed.has(hunkId)));
  const flagged = (hunkId: string) => seenAtAll(hunkId) || pending.has(hunkId);
  const viewedHunkIds: string[] = [];
  const seenLines: Record<string, number[]> = {};
  for (const [hunkId, origin] of sameAt) {
    if (viewed.has(origin)) viewedHunkIds.push(hunkId);
    else if (partly[origin]?.length) seenLines[hunkId] = [...partly[origin]!];
  }
  const changedSinceSeen = [
    ...[...touchedAt].filter(([hunkId, touched]) => !sameAt.has(hunkId) && [...touched].some(flagged)).map(([hunkId]) => hunkId),
    ...[...sameAt].filter(([, origin]) => pending.has(origin)).map(([hunkId]) => hunkId),
  ].sort(byHunkId);
  const start = pending.size > 0 && source.state.carry
    ? { fromViewId: source.state.carry.fromViewId, fromHeadSha: source.state.carry.fromHeadSha }
    : { fromViewId: source.viewId, fromHeadSha: chain[end]!.headSha };
  return {
    state: { viewedHunkIds: viewedHunkIds.sort(byHunkId), seenLines },
    carry: { ...start, changedSinceSeen, carried: viewedHunkIds.length },
  };
}

/** `f2.h10` after `f2.h9`, `f10` after `f9`. */
function byHunkId(a: string, b: string): number {
  return a.localeCompare(b, "en", { numeric: true });
}

/**
 * §19.5.1 the view the lineage is taken against: the newest earlier view of
 * the MR (any status, any generation) on another head that has a diff.
 */
export async function previousReviewViewWithDiff(
  store: Pick<ReviewViewStore, "listReviewViews">,
  view: Pick<ReviewViewRecord, "id" | "projectId" | "mergeRequestIid" | "headSha" | "createdAt">,
): Promise<ReviewViewRecord | undefined> {
  const views = await store.listReviewViews({ projectId: view.projectId, mergeRequestIid: view.mergeRequestIid, generation: "all" });
  return views
    .filter((candidate) => candidate.id !== view.id && candidate.headSha !== view.headSha && candidate.diff && candidate.createdAt < view.createdAt)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))[0];
}
