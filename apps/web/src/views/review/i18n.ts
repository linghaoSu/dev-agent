import type {
  DiffFile,
  NormalizedUnit,
  ReviewViewI18nKeyEntry,
  ReviewViewI18nKeyStatus,
  ReviewViewI18nOccurrence,
  ReviewViewI18nSnapshot,
} from "@ci-agent/shared";

/**
 * Pure helpers for the review view's static i18n enhancement:
 *   - resolving active display locale;
 *   - grouping occurrences per file & line;
 *   - formatting compact inline badge labels;
 *   - grouping missing / incomplete translations for the overview section.
 */

const INLINE_TEXT_MAX = 28;

export function activeI18nLocale(
  snapshot: ReviewViewI18nSnapshot | undefined,
  preferred: string | null | undefined,
): string {
  if (!snapshot || snapshot.locales.length === 0) return "";
  if (preferred && snapshot.locales.includes(preferred)) return preferred;
  return snapshot.defaultLocale || snapshot.locales[0]!;
}

/** Occurrences of one file on one side (`new` or `old`), indexed by 1-based line number. */
export function occurrencesByLine(
  snapshot: ReviewViewI18nSnapshot | undefined,
  fileId: string,
  side: "new" | "old",
): Map<number, ReviewViewI18nOccurrence[]> {
  const map = new Map<number, ReviewViewI18nOccurrence[]>();
  const list = snapshot?.occurrencesByFile[fileId];
  if (!list || list.length === 0) return map;
  for (const occ of list) {
    if (occ.side !== side) continue;
    const arr = map.get(occ.line) ?? [];
    arr.push(occ);
    map.set(occ.line, arr);
  }
  for (const arr of map.values()) {
    arr.sort((a, b) => a.endCol - b.endCol);
  }
  return map;
}

export interface InlineBadgeDisplay {
  status: ReviewViewI18nKeyStatus;
  /** Compact inline text shown after the key call. */
  label: string;
  /** Optional secondary count tag (e.g. `缺 1 语言`). */
  missingBadge?: string;
}

function truncateInline(value: string): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  if (oneLine.length <= INLINE_TEXT_MAX) return oneLine;
  return `${oneLine.slice(0, INLINE_TEXT_MAX - 1)}…`;
}

export function inlineBadgeDisplay(
  occurrence: ReviewViewI18nOccurrence,
  entry: ReviewViewI18nKeyEntry | undefined,
  locale: string,
): InlineBadgeDisplay {
  if (occurrence.dynamic) {
    return { status: "dynamic", label: "动态 Key" };
  }
  if (!entry || entry.status === "missing") {
    return { status: "missing", label: "缺失翻译" };
  }
  const active = entry.translations[locale];
  const fallbackLocale = !active
    ? Object.keys(entry.translations).find((l) => Boolean(entry.translations[l]?.value))
    : undefined;
  const displayValue = active?.value ?? (fallbackLocale ? entry.translations[fallbackLocale]?.value : undefined);

  if (entry.status === "complete") {
    return {
      status: "complete",
      label: displayValue ? truncateInline(displayValue) : entry.key,
    };
  }

  // Partial translation
  const missingCount = entry.missingLocales.length;
  const missingBadge = missingCount === 1 ? `缺 ${entry.missingLocales[0]}` : `缺 ${missingCount} 语言`;
  if (active?.value) {
    return {
      status: "partial",
      label: truncateInline(active.value),
      missingBadge,
    };
  }
  return {
    status: "partial",
    label: displayValue ? `${fallbackLocale}: ${truncateInline(displayValue)}` : `缺 ${locale}`,
    missingBadge,
  };
}

export interface OverviewMissingItem {
  occurrence: ReviewViewI18nOccurrence;
  entry: ReviewViewI18nKeyEntry;
  hunkId?: string;
  unitId?: string;
}

export interface OverviewMissingGroup {
  fileId: string;
  path: string;
  items: OverviewMissingItem[];
}

/**
 * Groups missing and partially-missing i18n occurrences by file for the
 * overview section, locating each occurrence's enclosing hunk and owning unit.
 */
export function overviewMissingGroups(
  snapshot: ReviewViewI18nSnapshot,
  files: readonly DiffFile[],
  unitByHunkId: ReadonlyMap<string, NormalizedUnit>,
): OverviewMissingGroup[] {
  const groups: OverviewMissingGroup[] = [];

  for (const file of files) {
    const list = snapshot.occurrencesByFile[file.fileId];
    if (!list || list.length === 0) continue;
    const items: OverviewMissingItem[] = [];
    const seenKeysOnFile = new Set<string>();

    for (const occ of list) {
      if (occ.side !== "new" || occ.dynamic) continue;
      const entry = snapshot.keys[occ.key];
      if (!entry || (entry.status !== "missing" && entry.status !== "partial")) continue;
      const dedup = `${occ.line}:${occ.key}`;
      if (seenKeysOnFile.has(dedup)) continue;
      seenKeysOnFile.add(dedup);

      const hunk = file.hunks.find(
        (h) => occ.line >= h.newStart && occ.line < h.newStart + Math.max(1, h.newLines),
      );
      const unit = hunk ? unitByHunkId.get(hunk.hunkId) : undefined;
      items.push({
        occurrence: occ,
        entry,
        ...(hunk ? { hunkId: hunk.hunkId } : {}),
        ...(unit ? { unitId: unit.unitId } : {}),
      });
    }

    if (items.length > 0) {
      // Prioritize added lines first, then missing before partial, then line order.
      items.sort((a, b) => {
        if (a.occurrence.added !== b.occurrence.added) return a.occurrence.added ? -1 : 1;
        if (a.entry.status !== b.entry.status) return a.entry.status === "missing" ? -1 : 1;
        return a.occurrence.line - b.occurrence.line;
      });
      groups.push({
        fileId: file.fileId,
        path: file.newPath ?? file.oldPath ?? file.fileId,
        items,
      });
    }
  }

  return groups;
}

export function frameworkDisplayName(framework: string): string {
  switch (framework) {
    case "vue-i18n":
      return "vue-i18n";
    case "i18next":
      return "i18next";
    case "react-intl":
      return "react-intl";
    case "next-intl":
      return "next-intl";
    case "umi":
      return "Umi Locale";
    default:
      return "通用 i18n";
  }
}

export function statusDisplayLabel(status: ReviewViewI18nKeyStatus): string {
  switch (status) {
    case "complete":
      return "已完整翻译";
    case "partial":
      return "部分缺失";
    case "missing":
      return "完全缺失";
    case "dynamic":
      return "动态 Key";
  }
}
