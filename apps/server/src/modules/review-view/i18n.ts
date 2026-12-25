import { execFile as execFileCallback } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import type {
  DiffFile,
  DiffSnapshot,
  ReviewViewI18nFramework,
  ReviewViewI18nKeyEntry,
  ReviewViewI18nKeyStatus,
  ReviewViewI18nLocaleFile,
  ReviewViewI18nLocaleParityGap,
  ReviewViewI18nOccurrence,
  ReviewViewI18nSnapshot,
  ReviewViewI18nTranslation,
} from "@ci-agent/shared";
import { hunkLines } from "@ci-agent/shared";

import {
  detectI18nFrameworks,
  discoverLocaleFiles,
  normalizeRepoPath,
  orderLocales,
  parseI18nAllySettings,
  type I18nAllySettings,
} from "./i18n-config.ts";
import { extractI18nOccurrences, isI18nSourcePath } from "./i18n-extract.ts";
import { parseLocaleFile, parseVueI18nBlocks, type ParsedLocaleEntry } from "./i18n-parser.ts";

const execFileAsync = promisify(execFileCallback);

export const MAX_I18N_KEYS = 500;
export const MAX_I18N_OCCURRENCES_PER_FILE = 200;
export const MAX_TRANSLATION_VALUE_CHARS = 300;
export const MAX_LOCALE_PARITY_GAPS = 100;
const MAX_LOCALE_FILE_BYTES = 2 * 1024 * 1024;
const GIT_CONCURRENCY = 8;

export interface ReviewViewI18nReader {
  listFiles(sha: string): Promise<string[]>;
  readFile(sha: string, filePath: string): Promise<string | undefined>;
}

export interface ComputeReviewViewI18nInput {
  cwd: string;
  baseSha: string;
  headSha: string;
  diff: DiffSnapshot;
  timeoutMs?: number;
  /** Injectable reader for unit tests without a git repo. */
  reader?: ReviewViewI18nReader;
}

function gitReader(cwd: string, timeout: number): ReviewViewI18nReader {
  const cache = new Map<string, Promise<string | undefined>>();
  return {
    async listFiles(sha: string): Promise<string[]> {
      const { stdout } = await execFileAsync(
        "git",
        ["-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", sha],
        { cwd, maxBuffer: 64 * 1024 * 1024, timeout },
      );
      return stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    },
    readFile(sha: string, filePath: string): Promise<string | undefined> {
      const cacheKey = `${sha}:${filePath}`;
      const existing = cache.get(cacheKey);
      if (existing) return existing;
      const promise = execFileAsync(
        "git",
        ["show", `${sha}:${filePath}`],
        { cwd, maxBuffer: 32 * 1024 * 1024, timeout },
      ).then(
        ({ stdout }) => (Buffer.byteLength(stdout) <= MAX_LOCALE_FILE_BYTES ? stdout : undefined),
        () => undefined,
      );
      cache.set(cacheKey, promise);
      return promise;
    },
  };
}

async function runConcurrent<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next]!;
        next += 1;
        await fn(item);
      }
    }),
  );
}

function truncateValue(value: string): string {
  if (value.length <= MAX_TRANSLATION_VALUE_CHARS) return value;
  return `${value.slice(0, MAX_TRANSLATION_VALUE_CHARS - 1)}…`;
}

/** Finds nearest ancestor `package.json` directories for a set of repo paths. */
function findPackageRoots(sourcePaths: readonly string[], allFileSet: ReadonlySet<string>): string[] {
  const roots = new Set<string>();
  for (const filePath of sourcePaths) {
    let dir = path.posix.dirname(filePath);
    while (true) {
      const pkgPath = dir === "." || dir === "" ? "package.json" : `${dir}/package.json`;
      if (allFileSet.has(pkgPath)) {
        roots.add(dir === "." ? "" : dir);
        break;
      }
      if (dir === "." || dir === "" || !dir.includes("/")) {
        if (allFileSet.has("package.json")) roots.add("");
        break;
      }
      dir = path.posix.dirname(dir);
    }
  }
  return [...roots];
}

function diffLineLookup(file: DiffFile): {
  newLines: Map<number, boolean>;
  oldLines: Set<number>;
} {
  const newLines = new Map<number, boolean>();
  const oldLines = new Set<number>();
  for (const hunk of file.hunks) {
    for (const line of hunkLines(hunk)) {
      if (line.kind !== "del" && line.newLine !== undefined) {
        newLines.set(line.newLine, line.kind === "add");
      }
      if (line.kind === "del" && line.oldLine !== undefined) {
        oldLines.add(line.oldLine);
      }
    }
  }
  return { newLines, oldLines };
}

/**
 * Computes the static `ReviewViewI18nSnapshot` for a diff.
 * Returns `undefined` when no i18n usages and no locale parity gaps are found.
 */
export async function computeReviewViewI18n(
  input: ComputeReviewViewI18nInput,
): Promise<ReviewViewI18nSnapshot | undefined> {
  const reader = input.reader ?? gitReader(input.cwd, input.timeoutMs ?? 30_000);
  const candidateFiles = input.diff.files.filter((file) => !file.binary && !file.generated);
  const sourceFiles = candidateFiles.filter((file) => {
    const p = file.newPath ?? file.oldPath ?? "";
    return isI18nSourcePath(p);
  });

  const changedPaths = new Set<string>(
    input.diff.files.flatMap((f) => [f.newPath, f.oldPath].filter((p): p is string => Boolean(p)).map(normalizeRepoPath)),
  );

  const allPaths = await reader.listFiles(input.headSha);
  const allFileSet = new Set(allPaths.map(normalizeRepoPath));

  // 1. Read `.vscode/settings.json` (root + package roots) for `i18n-ally.*` configuration.
  const packageRoots = findPackageRoots(
    sourceFiles.map((f) => normalizeRepoPath(f.newPath ?? f.oldPath ?? "")),
    allFileSet,
  );
  const settingsPaths = [
    ".vscode/settings.json",
    ...packageRoots.filter(Boolean).map((r) => `${r}/.vscode/settings.json`),
  ].filter((p) => allFileSet.has(p));

  let settings: I18nAllySettings | undefined;
  for (const settingsPath of settingsPaths) {
    const text = await reader.readFile(input.headSha, settingsPath);
    if (!text) continue;
    const parsed = parseI18nAllySettings(text);
    if (parsed) {
      // Prefix relative localesPaths with the settings file's package root when nested.
      const ownerRoot = settingsPath === ".vscode/settings.json" ? "" : settingsPath.slice(0, -".vscode/settings.json".length - 1);
      if (ownerRoot && parsed.localesPaths) {
        parsed.localesPaths = parsed.localesPaths.map((p) => normalizeRepoPath(`${ownerRoot}/${p}`));
      }
      settings = { ...settings, ...parsed };
    }
  }

  // 2. Detect frameworks from package.json files.
  const pkgPaths = [...new Set(["package.json", ...packageRoots.map((r) => (r ? `${r}/package.json` : "package.json"))])]
    .filter((p) => allFileSet.has(p));
  const frameworkSet = new Set<ReviewViewI18nFramework>();
  for (const pkgPath of pkgPaths) {
    const text = await reader.readFile(input.headSha, pkgPath);
    if (text) {
      for (const fw of detectI18nFrameworks(text)) frameworkSet.add(fw);
    }
  }

  // 3. Discover locale files across the repo.
  const localeFiles: ReviewViewI18nLocaleFile[] = discoverLocaleFiles(allPaths, {
    ...(settings?.localesPaths ? { localesPaths: settings.localesPaths } : {}),
    ...(settings?.ignoredLocales ? { ignoredLocales: settings.ignoredLocales } : {}),
    changedPaths,
    packageRoots,
  });

  const hasChangedLocaleFile = localeFiles.some((f) => f.changedInDiff);
  if (sourceFiles.length === 0 && !hasChangedLocaleFile) {
    return undefined;
  }

  // 4. Read and parse discovered locale files at `headSha` (and `baseSha` for changed locale files).
  const headContents = new Map<string, string>();
  const baseContents = new Map<string, string>();
  const localePaths = localeFiles.map((f) => f.path);

  await runConcurrent(localePaths, GIT_CONCURRENCY, async (filePath) => {
    const content = await reader.readFile(input.headSha, filePath);
    if (content !== undefined) headContents.set(filePath, content);
  });

  // Also pre-load sibling files referenced by TS/JS barrel imports (best-effort 1 hop).
  const tsJsLocaleFiles = localeFiles.filter((f) => f.format === "ts" || f.format === "js");
  if (tsJsLocaleFiles.length > 0) {
    const extraToRead: string[] = [];
    for (const lf of tsJsLocaleFiles) {
      const content = headContents.get(lf.path);
      if (!content) continue;
      const dir = path.posix.dirname(lf.path);
      const importRegex = /import\s+[A-Za-z_$][\w$]*\s+from\s+['"](\.[^'"]+)['"]/g;
      let m: RegExpExecArray | null;
      while ((m = importRegex.exec(content)) !== null) {
        const base = normalizeRepoPath(path.posix.join(dir, m[1]!));
        for (const ext of ["", ".ts", ".js", ".json", ".yml", ".yaml", "/index.ts", "/index.js"]) {
          const candidate = `${base}${ext}`;
          if (allFileSet.has(candidate) && !headContents.has(candidate)) {
            extraToRead.push(candidate);
            break;
          }
        }
      }
    }
    await runConcurrent([...new Set(extraToRead)], GIT_CONCURRENCY, async (filePath) => {
      const content = await reader.readFile(input.headSha, filePath);
      if (content !== undefined) headContents.set(filePath, content);
    });
  }

  const resolveImport = (specifier: string, fromPath: string): { path: string; content: string } | undefined => {
    const dir = path.posix.dirname(fromPath);
    const base = normalizeRepoPath(path.posix.join(dir, specifier));
    for (const ext of ["", ".ts", ".js", ".json", ".yml", ".yaml", "/index.ts", "/index.js"]) {
      const candidate = `${base}${ext}`;
      const content = headContents.get(candidate);
      if (content !== undefined) return { path: candidate, content };
    }
    return undefined;
  };

  // Dictionary: locale -> key -> ParsedLocaleEntry
  const dictByLocale = new Map<string, Map<string, ParsedLocaleEntry>>();
  // Namespace-aware dictionary: `${locale}\0${namespace}` -> key -> ParsedLocaleEntry
  const dictByLocaleNs = new Map<string, Map<string, ParsedLocaleEntry>>();
  // Changed key statuses in this MR's locale files: `${locale}\0${key}` -> "added" | "modified"
  const keyChangeByLocale = new Map<string, "added" | "modified">();
  // Keys newly added in this MR's locale files (for parity checking)
  const addedInLocaleFiles = new Map<string, { locales: Set<string>; sourcePath: string; sourceLine?: number }>();

  const changedLocaleFiles = localeFiles.filter((f) => f.changedInDiff);
  await runConcurrent(changedLocaleFiles, GIT_CONCURRENCY, async (lf) => {
    const content = await reader.readFile(input.baseSha, lf.path);
    if (content !== undefined) baseContents.set(lf.path, content);
  });

  for (const lf of localeFiles) {
    const content = headContents.get(lf.path);
    if (content === undefined) continue;
    const parsed = parseLocaleFile(content, lf.format, {
      filePath: lf.path,
      ...(settings?.keystyle ? { keystyle: settings.keystyle } : {}),
      resolveImport,
    });

    const localeMap = dictByLocale.get(lf.locale) ?? new Map<string, ParsedLocaleEntry>();
    dictByLocale.set(lf.locale, localeMap);

    const nsMap = lf.namespace
      ? (dictByLocaleNs.get(`${lf.locale}\0${lf.namespace}`) ?? new Map<string, ParsedLocaleEntry>())
      : undefined;
    if (lf.namespace && nsMap) dictByLocaleNs.set(`${lf.locale}\0${lf.namespace}`, nsMap);

    const nsPrefix = lf.namespace ? lf.namespace.replace(/\//g, ".") : undefined;

    for (const [k, entry] of parsed.entries()) {
      if (nsMap) {
        nsMap.set(k, entry);
        // Also index under `{namespace}.{key}` in the global locale map so both `t('ns:key')` and `t('ns.key')` resolve.
        if (nsPrefix) {
          localeMap.set(`${nsPrefix}.${k}`, entry);
        }
      }
      if (!localeMap.has(k)) {
        localeMap.set(k, entry);
      }
    }

    // Track added / modified keys when this locale file changed in the MR.
    if (lf.changedInDiff) {
      const baseText = baseContents.get(lf.path);
      const baseParsed = baseText !== undefined
        ? parseLocaleFile(baseText, lf.format, { filePath: lf.path, ...(settings?.keystyle ? { keystyle: settings.keystyle } : {}) })
        : new Map<string, ParsedLocaleEntry>();
      for (const [k, entry] of parsed.entries()) {
        const canonicalKey = nsPrefix ? `${nsPrefix}.${k}` : k;
        const prev = baseParsed.get(k);
        if (!prev) {
          keyChangeByLocale.set(`${lf.locale}\0${canonicalKey}`, "added");
          keyChangeByLocale.set(`${lf.locale}\0${k}`, "added");
          const existing = addedInLocaleFiles.get(canonicalKey) ?? {
            locales: new Set<string>(),
            sourcePath: entry.path ?? lf.path,
            sourceLine: entry.line,
          };
          existing.locales.add(lf.locale);
          addedInLocaleFiles.set(canonicalKey, existing);
        } else if (prev.value !== entry.value) {
          keyChangeByLocale.set(`${lf.locale}\0${canonicalKey}`, "modified");
          keyChangeByLocale.set(`${lf.locale}\0${k}`, "modified");
        }
      }
    }
  }

  // 5. Extract i18n usages from changed `.vue` / `.tsx` / `.ts` / `.jsx` / `.js` files.
  const occurrencesByFile: Record<string, ReviewViewI18nOccurrence[]> = {};
  const keysRecord: Record<string, ReviewViewI18nKeyEntry> = {};
  const discoveredLocales = new Set<string>(localeFiles.map((f) => f.locale));
  let truncated = false;

  const sourceContentsNew = new Map<string, string>();
  const sourceContentsOld = new Map<string, string>();

  await runConcurrent(sourceFiles, GIT_CONCURRENCY, async (file) => {
    if (file.newPath) {
      const text = await reader.readFile(input.headSha, file.newPath);
      if (text !== undefined) sourceContentsNew.set(file.fileId, text);
    }
    if (file.oldPath) {
      const text = await reader.readFile(input.baseSha, file.oldPath);
      if (text !== undefined) sourceContentsOld.set(file.fileId, text);
    }
  });

  // Collect Vue `<i18n>` local block locales as well.
  const vueLocalDicts = new Map<string, Map<string, Map<string, ParsedLocaleEntry>>>();
  for (const file of sourceFiles) {
    const filePath = file.newPath ?? file.oldPath ?? "";
    if (!filePath.toLowerCase().endsWith(".vue")) continue;
    const text = sourceContentsNew.get(file.fileId);
    if (!text) continue;
    const blocks = parseVueI18nBlocks(text, filePath);
    if (blocks.size > 0) {
      vueLocalDicts.set(file.fileId, blocks);
      for (const locale of blocks.keys()) {
        discoveredLocales.add(locale);
      }
      if (!localeFiles.some((lf) => lf.path === filePath && lf.format === "vue-block")) {
        for (const locale of blocks.keys()) {
          localeFiles.push({
            locale,
            path: filePath,
            format: "vue-block",
            changedInDiff: true,
          });
        }
      }
    }
  }

  const { locales, defaultLocale } = orderLocales(discoveredLocales, settings);
  const hasRepoLocales = locales.length > 0;

  const resolveEntry = (
    key: string,
    locale: string,
    namespace: string | undefined,
    vueLocal?: Map<string, Map<string, ParsedLocaleEntry>>,
  ): ParsedLocaleEntry | undefined => {
    const localHit = vueLocal?.get(locale)?.get(key);
    if (localHit) return localHit;
    if (namespace) {
      const nsHit = dictByLocaleNs.get(`${locale}\0${namespace}`)?.get(key);
      if (nsHit) return nsHit;
      const prefixed = dictByLocale.get(locale)?.get(`${namespace}.${key}`);
      if (prefixed) return prefixed;
    }
    if (settings?.defaultNamespace) {
      const defNsHit = dictByLocaleNs.get(`${locale}\0${settings.defaultNamespace}`)?.get(key);
      if (defNsHit) return defNsHit;
    }
    return dictByLocale.get(locale)?.get(key);
  };

  for (const file of sourceFiles) {
    const filePath = file.newPath ?? file.oldPath ?? "";
    const lookup = diffLineLookup(file);
    const fileOccurrences: ReviewViewI18nOccurrence[] = [];
    const vueLocal = vueLocalDicts.get(file.fileId);

    const newText = sourceContentsNew.get(file.fileId);
    if (newText) {
      const extracted = extractI18nOccurrences(newText, filePath, {
        hasRepoLocales,
        ...(settings?.namespaceSeparator ? { namespaceSeparator: settings.namespaceSeparator } : {}),
      });
      for (const usage of extracted) {
        const isAdded = lookup.newLines.get(usage.line);
        if (isAdded === undefined) continue;
        if (fileOccurrences.length >= MAX_I18N_OCCURRENCES_PER_FILE) {
          truncated = true;
          break;
        }
        const storageKey = usage.namespace ? `${usage.namespace}:${usage.key}` : usage.key;
        fileOccurrences.push({
          fileId: file.fileId,
          line: usage.line,
          side: "new",
          col: usage.col,
          endCol: usage.endCol,
          key: storageKey,
          callee: usage.callee,
          added: isAdded,
          ...(usage.dynamic ? { dynamic: true } : {}),
        });

        if (!usage.dynamic) {
          const existing = keysRecord[storageKey];
          if (existing) {
            if (isAdded) existing.inAddedLine = true;
          } else if (Object.keys(keysRecord).length < MAX_I18N_KEYS) {
            const translations: Record<string, ReviewViewI18nTranslation | null> = {};
            const missingLocales: string[] = [];
            for (const locale of locales) {
              const hit = resolveEntry(usage.key, locale, usage.namespace, vueLocal);
              if (hit && hit.value.trim().length > 0) {
                const change =
                  keyChangeByLocale.get(`${locale}\0${usage.key}`) ??
                  (usage.namespace ? keyChangeByLocale.get(`${locale}\0${usage.namespace}.${usage.key}`) : undefined);
                translations[locale] = {
                  value: truncateValue(hit.value),
                  ...(hit.path ? { path: hit.path } : {}),
                  ...(hit.line ? { line: hit.line } : {}),
                  ...(change ? { change } : {}),
                };
              } else {
                translations[locale] = null;
                missingLocales.push(locale);
              }
            }
            const status: ReviewViewI18nKeyStatus =
              locales.length === 0 || missingLocales.length === locales.length
                ? "missing"
                : missingLocales.length > 0
                  ? "partial"
                  : "complete";
            keysRecord[storageKey] = {
              key: storageKey,
              ...(usage.namespace ? { namespace: usage.namespace } : {}),
              status,
              translations,
              missingLocales,
              inAddedLine: isAdded,
            };
          } else {
            truncated = true;
          }
        }
      }
    }

    // Deleted lines: show what the deleted key used to translate to (without counting as added missing).
    const oldText = sourceContentsOld.get(file.fileId);
    if (oldText && lookup.oldLines.size > 0 && fileOccurrences.length < MAX_I18N_OCCURRENCES_PER_FILE) {
      const extractedOld = extractI18nOccurrences(oldText, filePath, {
        hasRepoLocales,
        ...(settings?.namespaceSeparator ? { namespaceSeparator: settings.namespaceSeparator } : {}),
      });
      for (const usage of extractedOld) {
        if (!lookup.oldLines.has(usage.line)) continue;
        if (fileOccurrences.length >= MAX_I18N_OCCURRENCES_PER_FILE) {
          truncated = true;
          break;
        }
        const storageKey = usage.namespace ? `${usage.namespace}:${usage.key}` : usage.key;
        fileOccurrences.push({
          fileId: file.fileId,
          line: usage.line,
          side: "old",
          col: usage.col,
          endCol: usage.endCol,
          key: storageKey,
          callee: usage.callee,
          added: false,
          ...(usage.dynamic ? { dynamic: true } : {}),
        });
        if (!usage.dynamic && !keysRecord[storageKey] && Object.keys(keysRecord).length < MAX_I18N_KEYS) {
          const translations: Record<string, ReviewViewI18nTranslation | null> = {};
          const missingLocales: string[] = [];
          for (const locale of locales) {
            const hit = resolveEntry(usage.key, locale, usage.namespace, vueLocal);
            if (hit && hit.value.trim().length > 0) {
              translations[locale] = {
                value: truncateValue(hit.value),
                ...(hit.path ? { path: hit.path } : {}),
                ...(hit.line ? { line: hit.line } : {}),
              };
            } else {
              translations[locale] = null;
              missingLocales.push(locale);
            }
          }
          const status: ReviewViewI18nKeyStatus =
            locales.length === 0 || missingLocales.length === locales.length
              ? "missing"
              : missingLocales.length > 0
                ? "partial"
                : "complete";
          keysRecord[storageKey] = {
            key: storageKey,
            ...(usage.namespace ? { namespace: usage.namespace } : {}),
            status,
            translations,
            missingLocales,
            inAddedLine: false,
          };
        }
      }
    }

    if (fileOccurrences.length > 0) {
      occurrencesByFile[file.fileId] = fileOccurrences;
    }
  }

  // 6. Compute cross-locale parity gaps for keys added in locale files in this MR.
  const localeParityGaps: ReviewViewI18nLocaleParityGap[] = [];
  if (locales.length > 1) {
    for (const [key, info] of addedInLocaleFiles.entries()) {
      const missingInLocales = locales.filter((locale) => {
        const hit = dictByLocale.get(locale)?.get(key);
        return !hit || hit.value.trim().length === 0;
      });
      if (missingInLocales.length > 0) {
        if (localeParityGaps.length >= MAX_LOCALE_PARITY_GAPS) {
          truncated = true;
          break;
        }
        localeParityGaps.push({
          key,
          addedInLocales: [...info.locales].sort(),
          missingInLocales,
          sourcePath: info.sourcePath,
          ...(info.sourceLine ? { sourceLine: info.sourceLine } : {}),
        });
      }
    }
  }

  const allOccurrences = Object.values(occurrencesByFile).flat();
  const dynamicKeys = new Set(allOccurrences.filter((o) => o.dynamic).map((o) => o.key)).size;
  const keyValues = Object.values(keysRecord);
  const completeKeys = keyValues.filter((k) => k.status === "complete").length;
  const partialKeys = keyValues.filter((k) => k.status === "partial").length;
  const missingKeys = keyValues.filter((k) => k.status === "missing").length;
  const addedMissingKeys = keyValues.filter((k) => k.inAddedLine && (k.status === "missing" || k.status === "partial")).length;

  // Nothing i18n-related in this MR: omit snapshot completely.
  if (keyValues.length === 0 && dynamicKeys === 0 && localeParityGaps.length === 0) {
    return undefined;
  }

  const frameworks: ReviewViewI18nFramework[] = frameworkSet.size > 0 ? [...frameworkSet] : ["generic"];

  return {
    frameworks,
    configSource: settings ? "i18n-ally" : "auto",
    locales,
    defaultLocale,
    localeFiles,
    keys: keysRecord,
    occurrencesByFile,
    localeParityGaps,
    stats: {
      totalKeys: keyValues.length,
      completeKeys,
      partialKeys,
      missingKeys,
      dynamicKeys,
      addedMissingKeys,
    },
    ...(truncated ? { truncated: true } : {}),
  };
}
