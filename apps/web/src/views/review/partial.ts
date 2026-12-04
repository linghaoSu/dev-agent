/**
 * §17.1 partial content: a GENERATING view of a batched MR publishes every
 * group as soon as its round finishes (groups run in parallel, so in any
 * order). Until then a group is `pending` and one `placeholder` unit
 * (`g5.p1`) covers its hunks. These pure derivations decide when the page
 * shows the workspace instead of the progress page, what the pending groups
 * say, and where a unit route lands once its placeholder is gone.
 */

import type { NormalizedReviewView, NormalizedUnit, ReviewGroup, ReviewViewProgress, ReviewViewResponse } from "@ci-agent/shared";

import { resolveUnit, type AdoptDraft, type ReviewIndex } from "./model.ts";
import { filesSearch } from "./navigation.ts";

export function isPlaceholder(unit: NormalizedUnit): boolean {
  return unit.placeholder === true;
}

/** The units a reader can open: everything but the placeholders of groups not organized yet. */
export function realUnits(units: readonly NormalizedUnit[]): NormalizedUnit[] {
  return units.filter((unit) => !isPlaceholder(unit));
}

/** GENERATING with content and a diff, and at least one group already organized. */
export function isPartial(response: ReviewViewResponse): boolean {
  return (
    response.view.status === "GENERATING" &&
    Boolean(response.content && response.diff) &&
    realUnits(response.content?.units ?? []).length > 0
  );
}

export interface PartialBanner {
  title: string;
  done: number;
  total: number;
  /** 0–100 for the progress bar. */
  percent: number;
}

/**「整理中 · 已完成 n/m 组」over partial content; null for any other view. */
export function partialBanner(response: ReviewViewResponse): PartialBanner | null {
  if (!isPartial(response)) return null;
  const progress = response.view.progress;
  const groups = response.content?.groups ?? [];
  let done: number;
  let total: number;
  if (progress?.phase === "units") {
    total = Math.max(progress.groupsTotal, progress.groups?.length ?? 0);
    done = Math.min(progress.groupsDone, total);
  } else {
    // No progress row (should not happen): count the planned groups of the content itself.
    const planned = groups.filter((group) => !group.synthetic);
    total = planned.length;
    done = planned.filter((group) => group.status !== "pending").length;
  }
  return {
    title: `整理中 · 已完成 ${done}/${total} 组`,
    done,
    total,
    percent: total > 0 ? Math.round((done / total) * 100) : 0,
  };
}

/**
 * A pending group's sidebar label: 「整理中」while its round runs,「等待中」
 * while it waits for a slot. A view that stopped generating with the group
 * still pending (an older CLOSED row) says「未完成」.
 */
export function pendingGroupLabel(groupId: string, progress: ReviewViewProgress | null | undefined, generating: boolean): "整理中" | "等待中" | "未完成" {
  if (!generating) return "未完成";
  const status = progress?.groups?.find((group) => group.groupId === groupId)?.status;
  return status === "pending" ? "等待中" : "整理中";
}

/** The group a unit id belongs to: "g5" for "g5.p1" and "g5.u2". */
export function groupIdOfUnitId(unitId: string): string {
  const dot = unitId.indexOf(".");
  return dot > 0 ? unitId.slice(0, dot) : unitId;
}

export type UnitRoute =
  /** `redirect`: the URL named something else (a placeholder that has since been organized); replace it. */
  | { kind: "unit"; unit: NormalizedUnit; redirect: boolean }
  | { kind: "placeholder"; unit: NormalizedUnit; group: ReviewGroup | undefined; redirect: boolean };

/**
 * Where `?unit=` lands in content that may be partial:
 * - a real unit: that unit;
 * - a placeholder: the placeholder page of its group;
 * - an id that no longer exists (the reader was on `g5.p1` and g5 finished):
 *   the group's first organized unit, else its placeholder, with `redirect`;
 * - nothing or an unknown group: the first unit to decide, never a placeholder
 *   while a real unit exists.
 */
export function resolveUnitRoute(content: NormalizedReviewView, requested: string | null | undefined): UnitRoute {
  const groupOf = (unit: NormalizedUnit) => content.groups?.find((group) => group.groupId === unit.groupId);
  const land = (unit: NormalizedUnit, redirect: boolean): UnitRoute =>
    isPlaceholder(unit) ? { kind: "placeholder", unit, group: groupOf(unit), redirect } : { kind: "unit", unit, redirect };
  const exact = requested ? content.units.find((unit) => unit.unitId === requested) : undefined;
  if (exact) return land(exact, false);
  if (requested) {
    const group = content.groups?.find((candidate) => candidate.groupId === groupIdOfUnitId(requested));
    if (group) {
      const members = group.unitIds.map((id) => content.units.find((unit) => unit.unitId === id)).filter((unit): unit is NormalizedUnit => unit !== undefined);
      const target = members.find((unit) => !isPlaceholder(unit)) ?? members[0];
      if (target) return land(target, true);
    }
  }
  // resolveUnit skips placeholders unless nothing else is left; content always has a unit here.
  return land(resolveUnit(content.units, null)!, false);
}

/** The placeholder page's「在文件视图查看原始 diff」: the first of its hunks in the file view. */
export function placeholderDiffSearch(unit: NormalizedUnit, index: ReviewIndex): string {
  const first = unit.hunkIds.map((hunkId) => index.hunkById.get(hunkId)).find((ref) => ref !== undefined);
  return first ? filesSearch(first.file.fileId, first.hunk.hunkId) : filesSearch();
}

/**
 * The adopt drafts after a refresh brought new units: what the reader edited
 * stays as it is, items of newly organized units are added with the default,
 * items that are gone are dropped. Returns `previous` itself when nothing changed.
 */
export function mergeAdoptDrafts(previous: AdoptDraft[], fresh: AdoptDraft[]): AdoptDraft[] {
  const known = new Map(previous.map((draft) => [draft.itemId, draft]));
  const merged = fresh.map((draft) => known.get(draft.itemId) ?? draft);
  const unchanged = merged.length === previous.length && merged.every((draft, position) => draft === previous[position]);
  return unchanged ? previous : merged;
}
