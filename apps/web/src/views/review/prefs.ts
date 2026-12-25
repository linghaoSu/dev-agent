import { useCallback, useEffect, useState } from "react";

/**
 * §18.10.9 display preferences: one versioned localStorage entry for every
 * view-independent display choice of the review view. Precedence is
 * URL parameter > stored choice > default; only the reader's own toggles are
 * written back (a URL override or an automatic rule never is).
 */
export const REVIEW_PREFS_KEY = "fe-agent:review-view:prefs:v1";

export interface ReviewPrefs {
  /** 堆叠 / 并排 */
  diffMode: "stacked" | "split";
  /** 换行 */
  wrap: boolean;
  /** 显示原始 diff (§13.9) */
  rawDiff: boolean;
  /** Pinned / floating sidebar (§18.10.1) */
  sidebar: "pinned" | "floating";
  /** Definition peek height in px (§18.8); clamped by the reader against the window. */
  peekHeight: number | null;
  /** §18.14 the unit page's right sidebar: open, collapsed into the annotation column, or closed. */
  unitAside: "open" | "collapsed" | "closed";
  /** The pinned / floating sidebar's width in px, dragged by its right edge; null: the layout's default. */
  sidebarWidth: number | null;
  /** Whether inline i18n translation pills are shown in diff code lines. */
  i18nInline: boolean;
  /** Preferred i18n preview locale; null follows the snapshot's defaultLocale. */
  i18nLocale: string | null;
}

/** How far the sidebar's width can be dragged. */
export const SIDEBAR_WIDTH_RANGE = { min: 240, max: 480 } as const;

export type ReviewPrefKey = keyof ReviewPrefs;

export const REVIEW_PREF_DEFAULTS: Readonly<ReviewPrefs> = Object.freeze({
  diffMode: "stacked",
  wrap: true,
  rawDiff: false,
  sidebar: "pinned",
  peekHeight: null,
  unitAside: "open",
  sidebarWidth: null,
  i18nInline: true,
  i18nLocale: null,
});

const VALID: { [K in ReviewPrefKey]: (value: unknown) => value is ReviewPrefs[K] } = {
  diffMode: (value): value is ReviewPrefs["diffMode"] => value === "stacked" || value === "split",
  wrap: (value): value is boolean => typeof value === "boolean",
  rawDiff: (value): value is boolean => typeof value === "boolean",
  sidebar: (value): value is ReviewPrefs["sidebar"] => value === "pinned" || value === "floating",
  peekHeight: (value): value is number | null => value === null || (typeof value === "number" && Number.isFinite(value) && value > 0),
  unitAside: (value): value is ReviewPrefs["unitAside"] => value === "open" || value === "collapsed" || value === "closed",
  sidebarWidth: (value): value is number | null =>
    value === null || (typeof value === "number" && Number.isFinite(value) && value >= SIDEBAR_WIDTH_RANGE.min && value <= SIDEBAR_WIDTH_RANGE.max),
  i18nInline: (value): value is boolean => typeof value === "boolean",
  i18nLocale: (value): value is string | null => value === null || (typeof value === "string" && value.length > 0),
};

/** Keys used before the versioned entry; read only when the entry lacks the field. */
const LEGACY: Partial<{ [K in ReviewPrefKey]: { key: string; parse: (raw: string) => ReviewPrefs[K] | undefined } }> = {
  rawDiff: { key: "ci-agent.review-view.raw-diff", parse: (raw) => (raw === "1" ? true : raw === "0" ? false : undefined) },
  sidebar: { key: "rv.sidebar", parse: (raw) => (raw === "floating" || raw === "pinned" ? raw : undefined) },
  peekHeight: {
    key: "rv.peek.height",
    parse: (raw) => {
      const value = Number(raw);
      return raw !== "" && Number.isFinite(value) && value > 0 ? value : undefined;
    },
  },
};

type Readable = Pick<Storage, "getItem"> | undefined;
type Writable = Pick<Storage, "getItem" | "setItem"> | undefined;

function readEntry(storage: Readable): Record<string, unknown> {
  try {
    const raw = storage?.getItem(REVIEW_PREFS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    // Corrupt JSON, private mode, blocked storage: defaults.
    return {};
  }
}

function legacyValue<K extends ReviewPrefKey>(storage: Readable, key: K): ReviewPrefs[K] | undefined {
  const legacy = LEGACY[key];
  if (!legacy) return undefined;
  try {
    const raw = storage?.getItem(legacy.key);
    return raw == null ? undefined : (legacy.parse(raw) as ReviewPrefs[K] | undefined);
  } catch {
    return undefined;
  }
}

/** One stored preference: the versioned entry, then a legacy key, then the default. Invalid values fall back. */
export function readReviewPref<K extends ReviewPrefKey>(storage: Readable, key: K): ReviewPrefs[K] {
  const entry = readEntry(storage);
  if (key in entry && VALID[key](entry[key])) return entry[key] as ReviewPrefs[K];
  return legacyValue(storage, key) ?? REVIEW_PREF_DEFAULTS[key];
}

export function readReviewPrefs(storage: Readable): ReviewPrefs {
  return {
    diffMode: readReviewPref(storage, "diffMode"),
    wrap: readReviewPref(storage, "wrap"),
    rawDiff: readReviewPref(storage, "rawDiff"),
    sidebar: readReviewPref(storage, "sidebar"),
    peekHeight: readReviewPref(storage, "peekHeight"),
    unitAside: readReviewPref(storage, "unitAside"),
    sidebarWidth: readReviewPref(storage, "sidebarWidth"),
    i18nInline: readReviewPref(storage, "i18nInline"),
    i18nLocale: readReviewPref(storage, "i18nLocale"),
  };
}

/** Writes one preference into the versioned entry, keeping the other valid fields. Never throws. */
export function writeReviewPref<K extends ReviewPrefKey>(storage: Writable, key: K, value: ReviewPrefs[K]): void {
  if (!VALID[key](value)) return;
  try {
    const entry = readEntry(storage);
    const next: Record<string, unknown> = {};
    for (const name of Object.keys(VALID) as ReviewPrefKey[]) {
      if (name in entry && VALID[name](entry[name])) next[name] = entry[name];
    }
    next[key] = value;
    storage?.setItem(REVIEW_PREFS_KEY, JSON.stringify(next));
  } catch {
    // Private mode or a full quota: the choice lasts for this page only.
  }
}

/** URL parameter > stored choice > default. `override` is null/undefined when the URL says nothing (or something invalid). */
export function resolveReviewPref<K extends ReviewPrefKey>(storage: Readable, key: K, override?: ReviewPrefs[K] | null): ReviewPrefs[K] {
  if (override !== undefined && override !== null && VALID[key](override)) return override;
  return readReviewPref(storage, key);
}

/** `?diff=split|stacked` and `?wrap=0|1`: a shared link can ask for a layout without changing the reader's stored choice. */
export function diffModeParam(params: URLSearchParams): ReviewPrefs["diffMode"] | null {
  const value = params.get("diff");
  return value === "split" || value === "stacked" ? value : null;
}

export function wrapParam(params: URLSearchParams): boolean | null {
  const value = params.get("wrap");
  return value === "1" ? true : value === "0" ? false : null;
}

function browserStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

/**
 * A display preference as React state. Shows `override ?? stored ?? default`;
 * whenever `override` changes (the URL gained, changed or lost the parameter
 * while the page stayed mounted) the value is resolved again, so dropping the
 * parameter brings back the stored choice. `set` shows and stores the reader's choice.
 */
export function useReviewPref<K extends ReviewPrefKey>(key: K, override?: ReviewPrefs[K] | null): [ReviewPrefs[K], (value: ReviewPrefs[K]) => void] {
  const [value, setValue] = useState<ReviewPrefs[K]>(() => resolveReviewPref(browserStorage(), key, override));
  useEffect(() => {
    setValue(resolveReviewPref(browserStorage(), key, override));
  }, [key, override]);
  const set = useCallback(
    (next: ReviewPrefs[K]) => {
      setValue(next);
      writeReviewPref(browserStorage(), key, next);
    },
    [key],
  );
  return [value, set];
}
