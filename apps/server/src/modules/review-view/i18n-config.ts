import path from "node:path";

import type {
  ReviewViewI18nFramework,
  ReviewViewI18nLocaleFile,
  ReviewViewI18nLocaleFormat,
} from "@ci-agent/shared";

/**
 * Configuration, framework detection, and locale file discovery for the review
 * view's static i18n analyzer, modeled after VS Code's `i18n-ally`.
 *
 * Everything here is pure (takes repo paths and file texts) so it can be unit
 * tested without git or filesystem fixtures.
 */

export interface I18nAllySettings {
  localesPaths?: string[];
  keystyle?: "nested" | "flat" | "auto";
  namespace?: boolean;
  pathMatcher?: string;
  sourceLanguage?: string;
  displayLanguage?: string;
  defaultNamespace?: string;
  namespaceSeparator?: string;
  ignoredLocales?: string[];
}

const SUPPORTED_LOCALE_EXTENSIONS: Record<string, ReviewViewI18nLocaleFormat> = {
  ".json": "json",
  ".json5": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".ts": "ts",
  ".mts": "ts",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
};

const CONVENTIONAL_LOCALE_DIR_NAMES = new Set([
  "locales",
  "locale",
  "lang",
  "langs",
  "i18n",
  "messages",
  "translations",
]);

const IGNORED_PATH_SEGMENTS = new Set([
  "node_modules",
  "dist",
  "build",
  ".git",
  ".next",
  ".nuxt",
  ".output",
  "coverage",
  "vendor",
  "__tests__",
  "__mocks__",
]);

const NON_LOCALE_NAMES = new Set([
  "index",
  "main",
  "common",
  "shared",
  "types",
  "type",
  "utils",
  "util",
  "helper",
  "helpers",
  "config",
  "const",
  "constants",
  "setup",
  "init",
  "i18n",
  "locale",
  "locales",
  "lang",
  "langs",
  "messages",
  "translations",
  "test",
  "spec",
  "mock",
  "mocks",
  "schema",
  "readme",
]);

/** Common ISO 639-1 two-letter language codes and short aliases used in frontend repos. */
const ISO_LANG_CODES = new Set([
  "af", "ar", "az", "be", "bg", "bn", "bs", "ca", "cn", "cs", "cy", "da", "de",
  "el", "en", "eo", "es", "et", "eu", "fa", "fi", "fil", "fo", "fr", "ga", "gl",
  "gu", "he", "hi", "hk", "hr", "hu", "hy", "id", "is", "it", "ja", "jp", "ka",
  "kk", "km", "kn", "ko", "kr", "ky", "lo", "lt", "lv", "mk", "ml", "mn", "mr",
  "ms", "mt", "my", "nb", "ne", "nl", "nn", "no", "pa", "pl", "pt", "ro", "ru",
  "si", "sk", "sl", "sq", "sr", "sv", "sw", "ta", "te", "th", "tl", "tr", "tw",
  "uk", "ur", "uz", "vi", "zh", "zu",
]);

/**
 * Strips `//` and `/* ... *\/` comments and trailing commas from JSONC text
 * (`.vscode/settings.json`), while preserving string literals untouched.
 */
export function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  // Remove trailing commas before `}` or `]` outside strings.
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** Reads `i18n-ally.*` keys from a `.vscode/settings.json` string; returns undefined if none are set. */
export function parseI18nAllySettings(text: string): I18nAllySettings | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(text));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const settings: I18nAllySettings = {};
  let found = false;

  const rawPaths = record["i18n-ally.localesPaths"];
  if (typeof rawPaths === "string" && rawPaths.trim()) {
    settings.localesPaths = rawPaths.split(",").map((p) => normalizeRepoPath(p.trim())).filter(Boolean);
    found = true;
  } else if (Array.isArray(rawPaths)) {
    const list = rawPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => normalizeRepoPath(p.trim()));
    if (list.length > 0) {
      settings.localesPaths = list;
      found = true;
    }
  }

  const keystyle = record["i18n-ally.keystyle"];
  if (keystyle === "nested" || keystyle === "flat" || keystyle === "auto") {
    settings.keystyle = keystyle;
    found = true;
  }

  if (typeof record["i18n-ally.namespace"] === "boolean") {
    settings.namespace = record["i18n-ally.namespace"];
    found = true;
  }

  if (typeof record["i18n-ally.pathMatcher"] === "string" && record["i18n-ally.pathMatcher"].trim()) {
    settings.pathMatcher = record["i18n-ally.pathMatcher"].trim();
    found = true;
  }

  if (typeof record["i18n-ally.sourceLanguage"] === "string" && record["i18n-ally.sourceLanguage"].trim()) {
    settings.sourceLanguage = record["i18n-ally.sourceLanguage"].trim();
    found = true;
  }

  if (typeof record["i18n-ally.displayLanguage"] === "string" && record["i18n-ally.displayLanguage"].trim()) {
    settings.displayLanguage = record["i18n-ally.displayLanguage"].trim();
    found = true;
  }

  if (typeof record["i18n-ally.defaultNamespace"] === "string" && record["i18n-ally.defaultNamespace"].trim()) {
    settings.defaultNamespace = record["i18n-ally.defaultNamespace"].trim();
    found = true;
  }

  if (typeof record["i18n-ally.namespaceSeparator"] === "string" && record["i18n-ally.namespaceSeparator"].length > 0) {
    settings.namespaceSeparator = record["i18n-ally.namespaceSeparator"];
    found = true;
  }

  const ignored = record["i18n-ally.ignoredLocales"];
  if (Array.isArray(ignored)) {
    const list = ignored.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
    if (list.length > 0) {
      settings.ignoredLocales = list;
      found = true;
    }
  }

  return found ? settings : undefined;
}

/** Detects i18n frameworks from a `package.json` string. */
export function detectI18nFrameworks(packageJsonText: string): ReviewViewI18nFramework[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJsonText);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const pkg = parsed as Record<string, unknown>;
  const deps = new Set<string>([
    ...Object.keys((pkg.dependencies as Record<string, unknown> | undefined) ?? {}),
    ...Object.keys((pkg.devDependencies as Record<string, unknown> | undefined) ?? {}),
    ...Object.keys((pkg.peerDependencies as Record<string, unknown> | undefined) ?? {}),
  ]);
  const found: ReviewViewI18nFramework[] = [];
  if (deps.has("vue-i18n") || deps.has("@intlify/unplugin-vue-i18n") || deps.has("@nuxtjs/i18n") || deps.has("@intlify/core")) {
    found.push("vue-i18n");
  }
  if (deps.has("i18next") || deps.has("react-i18next") || deps.has("next-i18next") || deps.has("i18next-vue")) {
    found.push("i18next");
  }
  if (deps.has("react-intl") || deps.has("@formatjs/intl")) {
    found.push("react-intl");
  }
  if (deps.has("next-intl")) {
    found.push("next-intl");
  }
  if (deps.has("@umijs/max") || deps.has("umi-plugin-locale") || deps.has("@umijs/plugin-locale")) {
    found.push("umi");
  }
  return found;
}

/**
 * Returns true if `segment` looks like a BCP-47 locale code (e.g. `zh-CN`,
 * `zh_CN`, `en`, `en-US`, `zh-Hans`, `ja`, `es-419`).
 */
export function isLikelyLocaleCode(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (!segment || NON_LOCALE_NAMES.has(lower)) return false;
  const match = /^([a-z]{2,3})(?:[-_]([a-z]{4}|[a-z]{2}|\d{3}))?(?:[-_]([a-z]{2}|\d{3}))?$/i.exec(segment);
  if (!match) return false;
  const lang = match[1]!.toLowerCase();
  return ISO_LANG_CODES.has(lang);
}

/** Normalizes repo-relative posix paths: strips leading `./` or `/` and trailing `/`. */
export function normalizeRepoPath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
}

function localeFormatOf(filePath: string): ReviewViewI18nLocaleFormat | undefined {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".d.ts") || /\.(?:test|spec)\.[^.]+$/.test(lower)) return undefined;
  const ext = path.posix.extname(lower);
  return SUPPORTED_LOCALE_EXTENSIONS[ext];
}

function hasIgnoredSegment(filePath: string): boolean {
  return filePath.split("/").some((part) => IGNORED_PATH_SEGMENTS.has(part));
}

export interface DiscoverLocaleFilesOptions {
  /** Explicit `i18n-ally.localesPaths` roots (repo-relative). */
  localesPaths?: readonly string[];
  /** Locale codes to ignore. */
  ignoredLocales?: readonly string[];
  /** Paths touched by the MR diff (to flag `changedInDiff`). */
  changedPaths?: ReadonlySet<string>;
  /**
   * Optional monorepo package prefixes (e.g. `["apps/web"]`) containing changed
   * source files. When auto-discovering (no `localesPaths`), locale dirs inside
   * these packages or at repo root are preferred.
   */
  packageRoots?: readonly string[];
}

/**
 * Discovers locale files from the repository's file list (`git ls-tree`).
 * Supports both flat (`locales/zh-CN.json`) and nested directory/namespace
 * (`locales/zh-CN/common.json`) layouts.
 */
export function discoverLocaleFiles(
  allPaths: readonly string[],
  options: DiscoverLocaleFilesOptions = {},
): ReviewViewI18nLocaleFile[] {
  const ignored = new Set((options.ignoredLocales ?? []).map((l) => l.toLowerCase()));
  const changed = options.changedPaths ?? new Set<string>();
  const explicitRoots = (options.localesPaths ?? []).map(normalizeRepoPath).filter(Boolean);

  const candidates: Array<{ root: string; rel: string; path: string; format: ReviewViewI18nLocaleFormat }> = [];

  for (const rawPath of allPaths) {
    const filePath = normalizeRepoPath(rawPath);
    if (!filePath || hasIgnoredSegment(filePath)) continue;
    const format = localeFormatOf(filePath);
    if (!format) continue;

    if (explicitRoots.length > 0) {
      for (const root of explicitRoots) {
        if (filePath.startsWith(`${root}/`)) {
          candidates.push({ root, rel: filePath.slice(root.length + 1), path: filePath, format });
          break;
        }
      }
      continue;
    }

    // Auto-discovery: find the last conventional locale dir segment in the path.
    const parts = filePath.split("/");
    let dirIndex = -1;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      if (CONVENTIONAL_LOCALE_DIR_NAMES.has(parts[i]!.toLowerCase())) {
        dirIndex = i;
        break;
      }
    }
    if (dirIndex < 0) continue;
    const root = parts.slice(0, dirIndex + 1).join("/");
    const rel = parts.slice(dirIndex + 1).join("/");
    candidates.push({ root, rel, path: filePath, format });
  }

  // Filter auto-discovered roots by packageRoots when provided (if any match).
  let filtered = candidates;
  if (explicitRoots.length === 0 && options.packageRoots && options.packageRoots.length > 0) {
    const roots = options.packageRoots.map(normalizeRepoPath);
    const inPackage = candidates.filter((c) =>
      roots.some((pkg) => (pkg === "" ? !c.root.includes("/") || c.root.startsWith("src/") || c.root.startsWith("public/") : c.root === pkg || c.root.startsWith(`${pkg}/`))),
    );
    if (inPackage.length > 0) {
      filtered = inPackage;
    }
  }

  // Group by locale root dir to handle `zh-CN/index.ts` alongside sibling namespace files cleanly.
  const byRootAndLocale = new Map<string, Array<{ rel: string; path: string; format: ReviewViewI18nLocaleFormat; locale: string; stem: string; parts: string[] }>>();

  for (const item of filtered) {
    const relParts = item.rel.split("/");
    const fileName = relParts[relParts.length - 1]!;
    const ext = path.posix.extname(fileName);
    const stem = fileName.slice(0, fileName.length - ext.length);

    if (relParts.length === 1) {
      // Flat layout: `{root}/{locale}.{ext}`
      if (!isLikelyLocaleCode(stem) || ignored.has(stem.toLowerCase())) continue;
      const key = `${item.root}\0${stem}`;
      const list = byRootAndLocale.get(key) ?? [];
      list.push({ ...item, locale: stem, stem, parts: relParts });
      byRootAndLocale.set(key, list);
    } else {
      // Directory layout: `{root}/{locale}/{namespace}.{ext}` (or nested subdirs)
      const firstDir = relParts[0]!;
      if (!isLikelyLocaleCode(firstDir) || ignored.has(firstDir.toLowerCase())) continue;
      const key = `${item.root}\0${firstDir}`;
      const list = byRootAndLocale.get(key) ?? [];
      list.push({ ...item, locale: firstDir, stem, parts: relParts });
      byRootAndLocale.set(key, list);
    }
  }

  const results: ReviewViewI18nLocaleFile[] = [];
  for (const entries of byRootAndLocale.values()) {
    const hasNonIndexSubfiles = entries.some((e) => e.parts.length > 1 && e.stem.toLowerCase() !== "index");
    for (const entry of entries) {
      if (entry.parts.length === 1) {
        results.push({
          locale: entry.locale,
          path: entry.path,
          format: entry.format,
          ...(changed.has(entry.path) ? { changedInDiff: true } : {}),
        });
      } else {
        // If `{locale}/index.ts` exists alongside sibling namespace files, skip `index` as a namespace
        // unless it's the only file in `{locale}/` (in which case it is the root barrel for that locale).
        if (entry.stem.toLowerCase() === "index" && hasNonIndexSubfiles) {
          continue;
        }
        const nsParts = entry.parts.slice(1, -1);
        const ns = entry.stem.toLowerCase() === "index"
          ? (nsParts.length > 0 ? nsParts.join("/") : undefined)
          : [...nsParts, entry.stem].join("/");
        results.push({
          locale: entry.locale,
          path: entry.path,
          ...(ns ? { namespace: ns } : {}),
          format: entry.format,
          ...(changed.has(entry.path) ? { changedInDiff: true } : {}),
        });
      }
    }
  }

  return results.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Picks the default display locale and orders all discovered locales so the
 * primary/default locale appears first.
 */
export function orderLocales(
  rawLocales: Iterable<string>,
  settings?: Pick<I18nAllySettings, "displayLanguage" | "sourceLanguage">,
): { locales: string[]; defaultLocale: string } {
  const unique = [...new Set(rawLocales)].sort((a, b) => a.localeCompare(b));
  if (unique.length === 0) return { locales: [], defaultLocale: "" };

  const findMatch = (preferred: string | undefined): string | undefined => {
    if (!preferred) return undefined;
    const lower = preferred.toLowerCase().replace(/_/g, "-");
    return (
      unique.find((l) => l.toLowerCase().replace(/_/g, "-") === lower) ??
      unique.find((l) => l.toLowerCase().replace(/_/g, "-").startsWith(`${lower}-`))
    );
  };

  const defaultLocale =
    findMatch(settings?.displayLanguage) ??
    findMatch(settings?.sourceLanguage) ??
    findMatch("zh-CN") ??
    findMatch("zh-Hans") ??
    findMatch("zh") ??
    findMatch("en-US") ??
    findMatch("en") ??
    unique[0]!;

  const locales = [defaultLocale, ...unique.filter((l) => l !== defaultLocale)];
  return { locales, defaultLocale };
}
