/**
 * Static i18n key usage extractor for `.vue`, `.tsx`, `.ts`, `.jsx`, and `.js`
 * source files, inspired by VS Code's `i18n-ally` framework matchers.
 *
 * Computes 1-based line numbers and 1-based UTF-16 column ranges `[col, endCol)`
 * matching `ReviewViewHoverToken` conventions so frontend diff rendering can
 * place inline annotations accurately.
 */

export interface ExtractedI18nUsage {
  /** 1-based line number. */
  line: number;
  /** 1-based UTF-16 start column of the key token (including quotes when applicable). */
  col: number;
  /** 1-based UTF-16 end column (exclusive) of the call / key anchor where the inline badge sits. */
  endCol: number;
  /** Extracted key (or raw expression when `dynamic` is true). */
  key: string;
  /** Optional explicit or hook-scoped namespace. */
  namespace?: string;
  /** Original call or component name (e.g. `$t`, `t`, `FormattedMessage`). */
  callee: string;
  /** True when the key is a dynamic expression (variable / template interpolation). */
  dynamic?: boolean;
  /** True when `useI18n({ useScope: 'local' })` was detected in a Vue SFC. */
  localScope?: boolean;
}

export interface ExtractI18nOptions {
  /** Whether the repository has discovered locale files (relaxes bare `t()` matching when true). */
  hasRepoLocales?: boolean;
  /** Namespace separator (default `:`). */
  namespaceSeparator?: string;
}

const I18N_SOURCE_EXT = /\.(?:vue|tsx|ts|jsx|js|mts|cts|mjs|cjs)$/i;

export function isI18nSourcePath(filePath: string): boolean {
  return I18N_SOURCE_EXT.test(filePath) && !filePath.toLowerCase().endsWith(".d.ts");
}

/**
 * Replaces JS/TS/HTML comments with spaces while keeping newlines intact so
 * character offsets map 1:1 back to original lines and columns.
 */
function maskComments(source: string, isVue: boolean): string {
  const chars = source.split("");
  const len = chars.length;
  let i = 0;
  let quote: string | null = null;
  let escaped = false;

  while (i < len) {
    const ch = chars[i]!;
    const next = chars[i + 1];

    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    // HTML comments in Vue templates: `<!-- ... -->`
    if (isVue && ch === "<" && next === "!" && chars[i + 2] === "-" && chars[i + 3] === "-") {
      for (let k = 0; k < 4; k += 1) chars[i + k] = " ";
      i += 4;
      while (i < len && !(chars[i] === "-" && chars[i + 1] === "-" && chars[i + 2] === ">")) {
        if (chars[i] !== "\n") chars[i] = " ";
        i += 1;
      }
      for (let k = 0; k < 3 && i < len; k += 1, i += 1) chars[i] = " ";
      continue;
    }

    if (ch === "'" || ch === "\"" || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i += 2;
      while (i < len && chars[i] !== "\n") {
        chars[i] = " ";
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i += 2;
      while (i < len && !(chars[i] === "*" && chars[i + 1] === "/")) {
        if (chars[i] !== "\n") chars[i] = " ";
        i += 1;
      }
      if (i < len) chars[i] = " ";
      if (i + 1 < len) chars[i + 1] = " ";
      i += 2;
      continue;
    }

    i += 1;
  }

  return chars.join("");
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(lineStarts: readonly number[], offset: number): { line: number; col: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const idx = Math.max(0, hi);
  return { line: idx + 1, col: offset - lineStarts[idx]! + 1 };
}

interface FileI18nContext {
  hasI18nHint: boolean;
  defaultNamespace?: string;
  keyPrefix?: string;
  localScope: boolean;
}

function detectFileContext(masked: string, isVue: boolean): FileI18nContext {
  const hasI18nHint =
    isVue ||
    /\b(?:useI18n|useTranslation|useTranslations|useIntl|createI18n|i18next|react-i18next|vue-i18n|react-intl|next-intl|formatMessage|FormattedMessage|<Trans\b|\$t\s*\(|i18n\.(?:global\.)?t\s*\()/
      .test(masked);

  let defaultNamespace: string | undefined;
  let keyPrefix: string | undefined;

  // `useTranslation('common')` or `useTranslation(['common', 'auth'])` or `useTranslation('common', { keyPrefix: 'user' })`
  const useTranslationMatch = /\buseTranslation\s*\(\s*(?:\[\s*)?["']([^"']+)["'](?:\s*,|\s*\])?([^)]*)\)/.exec(masked);
  if (useTranslationMatch) {
    defaultNamespace = useTranslationMatch[1];
    const opts = useTranslationMatch[2] ?? "";
    const prefixMatch = /\bkeyPrefix\s*:\s*["']([^"']+)["']/.exec(opts);
    if (prefixMatch) keyPrefix = prefixMatch[1];
  }

  // `useTranslations('Dashboard')` (next-intl)
  const nextIntlMatch = /\buseTranslations\s*\(\s*["']([^"']+)["']\s*\)/.exec(masked);
  if (nextIntlMatch && !keyPrefix) {
    keyPrefix = nextIntlMatch[1];
  }

  const localScope = /\buseI18n\s*\(\s*\{[^}]*\buseScope\s*:\s*["']local["']/.test(masked);

  return {
    hasI18nHint,
    ...(defaultNamespace ? { defaultNamespace } : {}),
    ...(keyPrefix ? { keyPrefix } : {}),
    localScope,
  };
}

/** Finds the matching closing `)` for a `(` at `openIndex` (same line or multi-line). */
function findMatchingParen(source: string, openIndex: number): number {
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitNamespaceKey(
  rawKey: string,
  separator: string,
  context: FileI18nContext,
  inlineNs?: string,
): { key: string; namespace?: string } {
  let ns = inlineNs ?? context.defaultNamespace;
  let key = rawKey;
  if (separator && rawKey.includes(separator)) {
    const idx = rawKey.indexOf(separator);
    ns = rawKey.slice(0, idx);
    key = rawKey.slice(idx + separator.length);
  }
  if (context.keyPrefix && !rawKey.includes(separator)) {
    key = `${context.keyPrefix}.${key}`;
  }
  return { key, ...(ns ? { namespace: ns } : {}) };
}

function isTestFile(filePath: string): boolean {
  return /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[^.]+$/i.test(filePath);
}

/**
 * Extracts all i18n key usages from a single `.vue` / `.tsx` / `.ts` / `.jsx` / `.js` file.
 */
export function extractI18nOccurrences(
  content: string,
  filePath: string,
  options: ExtractI18nOptions = {},
): ExtractedI18nUsage[] {
  if (!isI18nSourcePath(filePath)) return [];
  const isVue = filePath.toLowerCase().endsWith(".vue");
  const separator = options.namespaceSeparator ?? ":";
  const masked = maskComments(content, isVue);
  const lineStarts = buildLineStarts(content);
  const context = detectFileContext(masked, isVue);

  // Avoid matching bare `t(...)` in unrelated TS files (e.g. test utilities) when there's no i18n hint.
  const allowBareT = context.hasI18nHint || (Boolean(options.hasRepoLocales) && !isTestFile(filePath));

  const results: ExtractedI18nUsage[] = [];
  const seen = new Set<string>();

  const push = (
    startOffset: number,
    endOffset: number,
    key: string,
    callee: string,
    extra: { namespace?: string; dynamic?: boolean } = {},
  ) => {
    const start = offsetToLineCol(lineStarts, startOffset);
    // Keep anchor on the same line as the key start when a call spans multiple lines.
    const sameLineEnd = content.indexOf("\n", startOffset);
    const clampedEndOffset = sameLineEnd >= 0 && endOffset > sameLineEnd ? sameLineEnd : endOffset;
    const end = offsetToLineCol(lineStarts, Math.max(startOffset + 1, clampedEndOffset));
    const dedup = `${start.line}:${start.col}:${key}`;
    if (seen.has(dedup)) return;
    seen.add(dedup);
    results.push({
      line: start.line,
      col: start.col,
      endCol: end.col,
      key,
      callee,
      ...(extra.namespace ? { namespace: extra.namespace } : {}),
      ...(extra.dynamic ? { dynamic: true } : {}),
      ...(context.localScope ? { localScope: true } : {}),
    });
  };

  // 1. Function calls: `$t(...)`, `$tc(...)`, `$te(...)`, `i18n.t(...)`, `i18n.global.t(...)`, `i18next.t(...)`, `t(...)`
  const callRegex = /(?<![A-Za-z0-9_$.])((?:i18next|i18n\.global|i18n)\.(?:t|tc|te)|\$t[ce]?|t)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = callRegex.exec(masked)) !== null) {
    const callee = match[1]!;
    if (callee === "t" && !allowBareT) continue;
    // Skip function declarations like `function t(...)` or method definitions `t(key: string) {`
    const before = masked.slice(Math.max(0, match.index - 20), match.index);
    if (/\bfunction\s+$/.test(before) || /\b(?:const|let|var)\s+$/.test(before)) continue;

    const openParen = match.index + match[0].length - 1;
    const closeParen = findMatchingParen(masked, openParen);
    if (closeParen < 0) continue;

    const argsText = masked.slice(openParen + 1, closeParen);
    const trimmedArgs = argsText.trim();
    if (!trimmedArgs) continue;

    // Static string literal as first argument: `'key'`, `"key"`, or `` `key` `` (without `${}`)
    const staticLiteral = /^\s*(['"`])((?:\\.|(?!\1)[^\\\r\n])*)\1(?:\s*,|\s*$)/.exec(argsText);
    if (staticLiteral) {
      const quote = staticLiteral[1]!;
      const rawKey = staticLiteral[2]!;
      if (!rawKey) continue;
      if (quote === "`" && rawKey.includes("${")) {
        // Template literal with interpolation -> dynamic
        push(openParen + 1, closeParen + 1, rawKey, callee, { dynamic: true });
        continue;
      }
      // Check for inline `{ ns: 'namespace' }` option in remaining args
      const restArgs = argsText.slice(staticLiteral[0].length);
      const nsOpt = /\bns\s*:\s*['"]([^'"]+)['"]/.exec(restArgs)?.[1];
      const resolved = splitNamespaceKey(rawKey, separator, context, nsOpt);
      push(openParen + 1, closeParen + 1, resolved.key, callee, {
        ...(resolved.namespace ? { namespace: resolved.namespace } : {}),
      });
    } else if (callee !== "t" || context.hasI18nHint) {
      // Dynamic key (variable, ternary, template expression): record only if it looks like a real call
      // (avoid false positives on TS parameter lists like `t(a: number)`).
      if (!/^[A-Za-z_$][\w$]*\s*\??\s*:/.test(trimmedArgs)) {
        const firstArg = trimmedArgs.split(",")[0]!.trim().slice(0, 60);
        if (firstArg) {
          push(openParen + 1, closeParen + 1, firstArg, callee, { dynamic: true });
        }
      }
    }
  }

  // 2. `formatMessage({ id: '...' })` / `intl.formatMessage({ id: '...' })` (react-intl / umi)
  const formatMsgRegex = /(?<![A-Za-z0-9_$])((?:intl\.)?formatMessage)\s*\(\s*\{[^}]*?\bid\s*:\s*(['"])([^'"]+)\2/g;
  while ((match = formatMsgRegex.exec(masked)) !== null) {
    const callee = match[1]!;
    const rawKey = match[3]!;
    if (!rawKey) continue;
    const keyStart = match.index + match[0].lastIndexOf(match[2]!, match[0].length - 2);
    const keyEnd = match.index + match[0].length;
    const resolved = splitNamespaceKey(rawKey, separator, context);
    push(keyStart, keyEnd, resolved.key, callee, {
      ...(resolved.namespace ? { namespace: resolved.namespace } : {}),
    });
  }

  // 3. JSX / Vue template components: `<Trans i18nKey="...">`, `<FormattedMessage id="...">`, `<i18n-t keypath="...">`
  const componentRegex = /<(Trans|FormattedMessage|i18n-t)\b[^>]*?\b(i18nKey|id|keypath)\s*=\s*(['"])([^'"]+)\3/g;
  while ((match = componentRegex.exec(masked)) !== null) {
    const callee = `<${match[1]!}>`;
    const rawKey = match[4]!;
    if (!rawKey) continue;
    const nsAttr = /\bns\s*=\s*['"]([^'"]+)['"]/.exec(match[0])?.[1];
    const keyEnd = match.index + match[0].length;
    const keyStart = keyEnd - rawKey.length - 2;
    const resolved = splitNamespaceKey(rawKey, separator, context, nsAttr);
    push(keyStart, keyEnd, resolved.key, callee, {
      ...(resolved.namespace ? { namespace: resolved.namespace } : {}),
    });
  }

  // 4. Vue `v-t="'key'"` directive
  if (isVue) {
    const vtRegex = /\bv-t\s*=\s*"'([^']+)'"|\bv-t\s*=\s*'"([^"]+)"'/g;
    while ((match = vtRegex.exec(masked)) !== null) {
      const rawKey = match[1] ?? match[2] ?? "";
      if (!rawKey) continue;
      const resolved = splitNamespaceKey(rawKey, separator, context);
      push(match.index, match.index + match[0].length, resolved.key, "v-t", {
        ...(resolved.namespace ? { namespace: resolved.namespace } : {}),
      });
    }
  }

  return results.sort((a, b) => (a.line !== b.line ? a.line - b.line : a.col - b.col));
}
