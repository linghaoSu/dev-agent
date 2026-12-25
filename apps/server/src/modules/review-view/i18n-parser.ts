import yaml from "js-yaml";

import type { ReviewViewI18nLocaleFormat } from "@ci-agent/shared";

import { stripJsonComments } from "./i18n-config.ts";

/**
 * Safe static parsers for locale files (JSON, YAML, static TS/JS object
 * exports, and Vue SFC `<i18n>` custom blocks).
 *
 * Never executes repository code (`eval`, `Function`, dynamic `import()`).
 */

export interface ParsedLocaleEntry {
  value: string;
  /** 1-based line number where this key is defined in `path`. */
  line: number;
  /** Originating file path (may differ from barrel file when an import was expanded). */
  path?: string;
}

export interface ParseLocaleOptions {
  filePath?: string;
  keystyle?: "nested" | "flat" | "auto";
  /**
   * Resolves a relative JS/TS import specifier (e.g. `./common`) from `filePath`
   * to `{ path, content }` so barrel files like `zh-CN/index.ts` can be expanded
   * statically.
   */
  resolveImport?: (specifier: string, fromPath: string) => { path: string; content: string } | undefined;
  /** Internal recursion guard for barrel imports. */
  visited?: Set<string>;
}

/** Flattens a parsed JSON/YAML object into dot-separated keys. */
function flattenObject(
  obj: Record<string, unknown>,
  prefix: string,
  out: Array<{ key: string; leafKey: string; value: string }>,
): void {
  for (const [k, v] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "string") {
      out.push({ key: fullKey, leafKey: k, value: v });
    } else if (typeof v === "number" || typeof v === "boolean") {
      out.push({ key: fullKey, leafKey: k, value: String(v) });
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      flattenObject(v as Record<string, unknown>, fullKey, out);
    }
  }
}

/**
 * Estimates 1-based line numbers for keys in JSON/YAML text by scanning forward
 * in document order for each leaf key token.
 */
function attachLineNumbers(
  text: string,
  entries: ReadonlyArray<{ key: string; leafKey: string; value: string }>,
  filePath?: string,
): Map<string, ParsedLocaleEntry> {
  const lines = text.split(/\r?\n/);
  const result = new Map<string, ParsedLocaleEntry>();
  let cursor = 0;

  for (const entry of entries) {
    const escapedFull = escapeRegex(entry.key);
    const escapedLeaf = escapeRegex(entry.leafKey);
    const pattern = new RegExp(`(?:["'](?:${escapedFull}|${escapedLeaf})["']|(?:^|[\\s{,])(?:${escapedFull}|${escapedLeaf}))\\s*:`);

    let foundLine = 1;
    let matched = false;
    for (let i = cursor; i < lines.length; i += 1) {
      if (pattern.test(lines[i]!)) {
        foundLine = i + 1;
        cursor = i;
        matched = true;
        break;
      }
    }
    if (!matched) {
      for (let i = 0; i < cursor; i += 1) {
        if (pattern.test(lines[i]!)) {
          foundLine = i + 1;
          break;
        }
      }
    }
    result.set(entry.key, {
      value: entry.value,
      line: foundLine,
      ...(filePath ? { path: filePath } : {}),
    });
  }
  return result;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parseJsonLocale(content: string, options: ParseLocaleOptions = {}): Map<string, ParsedLocaleEntry> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(content));
  } catch {
    return new Map();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
  const flat: Array<{ key: string; leafKey: string; value: string }> = [];
  flattenObject(parsed as Record<string, unknown>, "", flat);
  return attachLineNumbers(content, flat, options.filePath);
}

export function parseYamlLocale(content: string, options: ParseLocaleOptions = {}): Map<string, ParsedLocaleEntry> {
  let parsed: unknown;
  try {
    parsed = yaml.load(content);
  } catch {
    return new Map();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
  const flat: Array<{ key: string; leafKey: string; value: string }> = [];
  flattenObject(parsed as Record<string, unknown>, "", flat);
  return attachLineNumbers(content, flat, options.filePath);
}

// ---------------------------------------------------------------------------
// Safe static TS / JS object literal parser (no eval)
// ---------------------------------------------------------------------------

interface Token {
  kind: "string" | "ident" | "number" | "punct" | "spread";
  value: string;
  line: number;
}

function tokenizeJs(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  const len = source.length;

  while (i < len) {
    const ch = source[i]!;
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }
    // Spread operator
    if (ch === "." && source[i + 1] === "." && source[i + 2] === ".") {
      tokens.push({ kind: "spread", value: "...", line });
      i += 3;
      continue;
    }
    // String or static template literal
    if (ch === "'" || ch === "\"" || ch === "`") {
      const quote = ch;
      const startLine = line;
      i += 1;
      let val = "";
      let hasInterpolation = false;
      while (i < len && source[i] !== quote) {
        const cur = source[i]!;
        if (cur === "\\") {
          const next = source[i + 1];
          if (next === "n") val += "\n";
          else if (next === "t") val += "\t";
          else if (next === "r") val += "\r";
          else if (next === "\n") {
            line += 1;
          } else if (next !== undefined) {
            val += next;
          }
          i += 2;
          continue;
        }
        if (quote === "`" && cur === "$" && source[i + 1] === "{") {
          hasInterpolation = true;
        }
        if (cur === "\n") line += 1;
        val += cur;
        i += 1;
      }
      if (i < len && source[i] === quote) i += 1;
      tokens.push({ kind: "string", value: hasInterpolation ? val : val, line: startLine });
      continue;
    }
    // Identifier
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_$-]/.test(source[i]!)) {
        // Stop before `-` unless it's not part of a JS identifier
        if (source[i] === "-") break;
        i += 1;
      }
      tokens.push({ kind: "ident", value: source.slice(start, i), line });
      continue;
    }
    // Number
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < len && /[0-9._]/.test(source[i]!)) i += 1;
      tokens.push({ kind: "number", value: source.slice(start, i), line });
      continue;
    }
    // Punctuation
    tokens.push({ kind: "punct", value: ch, line });
    i += 1;
  }
  return tokens;
}

type StaticValue =
  | { kind: "leaf"; value: string; line: number; path?: string }
  | { kind: "object"; entries: Map<string, StaticValue> };

function flattenStaticObject(
  obj: Map<string, StaticValue>,
  prefix: string,
  out: Map<string, ParsedLocaleEntry>,
  defaultPath?: string,
): void {
  for (const [k, v] of obj.entries()) {
    const fullKey = prefix ? `${prefix}.${k}` : k;
    if (v.kind === "leaf") {
      out.set(fullKey, {
        value: v.value,
        line: v.line,
        ...((v.path ?? defaultPath) ? { path: v.path ?? defaultPath } : {}),
      });
    } else {
      flattenStaticObject(v.entries, fullKey, out, defaultPath);
    }
  }
}

function entriesToStaticObject(entries: Map<string, ParsedLocaleEntry>): Map<string, StaticValue> {
  const root = new Map<string, StaticValue>();
  for (const [key, entry] of entries.entries()) {
    root.set(key, {
      kind: "leaf",
      value: entry.value,
      line: entry.line,
      ...(entry.path ? { path: entry.path } : {}),
    });
  }
  return root;
}

/**
 * Statically parses a TS/JS locale file exporting a plain object (`export default { ... }`,
 * `module.exports = { ... }`, `export default defineMessages({ ... })`, or a local `const`
 * variable exported as default), with optional static resolution of relative `import`s.
 */
export function parseTsJsLocale(content: string, options: ParseLocaleOptions = {}): Map<string, ParsedLocaleEntry> {
  const visited = options.visited ?? new Set<string>();
  if (options.filePath) {
    if (visited.has(options.filePath)) return new Map();
    visited.add(options.filePath);
  }

  const tokens = tokenizeJs(content);
  const importedMaps = new Map<string, Map<string, StaticValue>>();
  const localObjects = new Map<string, Map<string, StaticValue>>();

  let pos = 0;
  const peek = (offset = 0) => tokens[pos + offset];
  const next = () => tokens[pos++];

  const skipBalanced = (open: string, close: string) => {
    if (peek()?.value !== open) return;
    let depth = 0;
    while (pos < tokens.length) {
      const tok = next()!;
      if (tok.value === open) depth += 1;
      else if (tok.value === close) {
        depth -= 1;
        if (depth === 0) break;
      }
    }
  };

  const parseObjectLiteral = (): Map<string, StaticValue> => {
    const map = new Map<string, StaticValue>();
    if (peek()?.value !== "{") return map;
    next(); // consume `{`

    while (pos < tokens.length && peek()?.value !== "}") {
      const tok = peek()!;
      if (tok.value === ",") {
        next();
        continue;
      }
      // Spread: `...ident`
      if (tok.kind === "spread") {
        next();
        const target = peek();
        if (target?.kind === "ident") {
          next();
          const source = localObjects.get(target.value) ?? importedMaps.get(target.value);
          if (source) {
            for (const [k, v] of source.entries()) {
              map.set(k, v);
            }
          }
        }
        continue;
      }

      // Key: identifier, string, or number
      let key: string | undefined;
      let keyLine = tok.line;
      if (tok.kind === "ident" || tok.kind === "string" || tok.kind === "number") {
        key = tok.value;
        keyLine = tok.line;
        next();
      } else {
        // Computed property `[expr]: ...` or unknown syntax: skip to next comma / `}`
        if (tok.value === "[") skipBalanced("[", "]");
        else next();
        continue;
      }

      // Shorthand property: `{ common, auth }`
      if (peek()?.value === "," || peek()?.value === "}") {
        const ref = localObjects.get(key) ?? importedMaps.get(key);
        if (ref) {
          map.set(key, { kind: "object", entries: ref });
        }
        if (peek()?.value === ",") next();
        continue;
      }

      if (peek()?.value !== ":") {
        // Method shorthand or unsupported syntax — skip balanced block if any
        if (peek()?.value === "(") skipBalanced("(", ")");
        if (peek()?.value === "{") skipBalanced("{", "}");
        continue;
      }
      next(); // consume `:`

      const valTok = peek();
      if (!valTok) break;

      if (valTok.kind === "string") {
        next();
        // Handle string concatenation: `'a' + 'b'`
        let combined = valTok.value;
        while (peek()?.value === "+" && peek(1)?.kind === "string") {
          next();
          combined += next()!.value;
        }
        map.set(key, { kind: "leaf", value: combined, line: keyLine, ...(options.filePath ? { path: options.filePath } : {}) });
      } else if (valTok.kind === "number") {
        next();
        map.set(key, { kind: "leaf", value: valTok.value, line: keyLine, ...(options.filePath ? { path: options.filePath } : {}) });
      } else if (valTok.kind === "ident" && (valTok.value === "true" || valTok.value === "false")) {
        next();
        map.set(key, { kind: "leaf", value: valTok.value, line: keyLine, ...(options.filePath ? { path: options.filePath } : {}) });
      } else if (valTok.value === "{") {
        map.set(key, { kind: "object", entries: parseObjectLiteral() });
      } else if (valTok.kind === "ident") {
        next();
        const ref = localObjects.get(valTok.value) ?? importedMaps.get(valTok.value);
        if (ref) {
          map.set(key, { kind: "object", entries: ref });
        } else {
          // Skip call args or member access
          while (peek()?.value === "." || peek()?.value === "(") {
            if (peek()?.value === ".") {
              next();
              if (peek()?.kind === "ident") next();
            } else {
              skipBalanced("(", ")");
            }
          }
        }
      } else if (valTok.value === "[") {
        skipBalanced("[", "]");
      } else if (valTok.value === "(") {
        skipBalanced("(", ")");
      } else {
        next();
      }

      // Skip TypeScript `as const` / `satisfies ...` after a value
      while (peek()?.kind === "ident" && (peek()?.value === "as" || peek()?.value === "satisfies")) {
        next();
        while (pos < tokens.length && peek()?.value !== "," && peek()?.value !== "}") {
          if (peek()?.value === "{") skipBalanced("{", "}");
          else if (peek()?.value === "(") skipBalanced("(", ")");
          else next();
        }
      }
      if (peek()?.value === ",") next();
    }

    if (peek()?.value === "}") next();
    return map;
  };

  let defaultExport: Map<string, StaticValue> | undefined;

  while (pos < tokens.length) {
    const tok = peek()!;

    // Static default import: `import foo from './foo'`
    if (tok.kind === "ident" && tok.value === "import") {
      next();
      if (peek()?.kind === "ident" && peek()?.value !== "type") {
        const ident = next()!.value;
        if (peek()?.kind === "ident" && peek()?.value === "from" && peek(1)?.kind === "string") {
          next();
          const specifier = next()!.value;
          if (options.resolveImport && options.filePath && specifier.startsWith(".")) {
            const resolved = options.resolveImport(specifier, options.filePath);
            if (resolved) {
              const ext = resolved.path.toLowerCase();
              const parsed = ext.endsWith(".json")
                ? parseJsonLocale(resolved.content, { filePath: resolved.path })
                : ext.endsWith(".yml") || ext.endsWith(".yaml")
                  ? parseYamlLocale(resolved.content, { filePath: resolved.path })
                  : parseTsJsLocale(resolved.content, { ...options, filePath: resolved.path, visited });
              importedMaps.set(ident, entriesToStaticObject(parsed));
            }
          }
        }
      }
      continue;
    }

    // Local `const messages = { ... }` or `export const messages = { ... }`
    if (tok.kind === "ident" && (tok.value === "const" || tok.value === "let" || tok.value === "var")) {
      next();
      const ident = peek();
      if (ident?.kind === "ident") {
        next();
        // Optional TypeScript type annotation `: Record<...>`
        if (peek()?.value === ":") {
          while (pos < tokens.length && peek()?.value !== "=" && peek()?.value !== ";") {
            if (peek()?.value === "{") skipBalanced("{", "}");
            else if (peek()?.value === "<") {
              next();
            } else next();
          }
        }
        if (peek()?.value === "=") {
          next();
          // Unwrap helper calls like `defineMessages({ ... })` or `({ ... })`
          if (peek()?.kind === "ident" && peek(1)?.value === "(") {
            next();
            next();
          } else if (peek()?.value === "(") {
            next();
          }
          if (peek()?.value === "{") {
            localObjects.set(ident.value, parseObjectLiteral());
          }
        }
      }
      continue;
    }

    // `export default ...`
    if (tok.kind === "ident" && tok.value === "export" && peek(1)?.kind === "ident" && peek(1)?.value === "default") {
      next();
      next();
      if (peek()?.kind === "ident" && peek(1)?.value === "(") {
        next();
        next();
      } else if (peek()?.value === "(") {
        next();
      }
      if (peek()?.value === "{") {
        defaultExport = parseObjectLiteral();
      } else if (peek()?.kind === "ident") {
        const refName = next()!.value;
        defaultExport = localObjects.get(refName) ?? importedMaps.get(refName);
      }
      continue;
    }

    // `module.exports = { ... }`
    if (
      tok.kind === "ident" &&
      tok.value === "module" &&
      peek(1)?.value === "." &&
      peek(2)?.value === "exports" &&
      peek(3)?.value === "="
    ) {
      pos += 4;
      if (peek()?.value === "{") {
        defaultExport = parseObjectLiteral();
      } else if (peek()?.kind === "ident") {
        const refName = next()!.value;
        defaultExport = localObjects.get(refName) ?? importedMaps.get(refName);
      }
      continue;
    }

    next();
  }

  if (!defaultExport) return new Map();
  const out = new Map<string, ParsedLocaleEntry>();
  flattenStaticObject(defaultExport, "", out, options.filePath);
  return out;
}

export function parseLocaleFile(
  content: string,
  format: ReviewViewI18nLocaleFormat,
  options: ParseLocaleOptions = {},
): Map<string, ParsedLocaleEntry> {
  if (format === "json") return parseJsonLocale(content, options);
  if (format === "yaml") return parseYamlLocale(content, options);
  if (format === "ts" || format === "js") return parseTsJsLocale(content, options);
  return new Map();
}

/**
 * Extracts `<i18n>` custom blocks from a Vue SFC.
 * Supports `<i18n>{ "en": { ... }, "zh-CN": { ... } }</i18n>`,
 * `<i18n lang="yaml">...</i18n>`, and `<i18n locale="zh-CN">...</i18n>`.
 */
export function parseVueI18nBlocks(
  vueContent: string,
  filePath?: string,
): Map<string, Map<string, ParsedLocaleEntry>> {
  const byLocale = new Map<string, Map<string, ParsedLocaleEntry>>();
  const blockRegex = /<i18n\b([^>]*)>([\s\S]*?)<\/i18n>/gi;
  let match: RegExpExecArray | null;

  while ((match = blockRegex.exec(vueContent)) !== null) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    const startOffset = match.index + match[0].indexOf(">") + 1;
    const lineOffset = vueContent.slice(0, startOffset).split("\n").length - 1;

    const langMatch = /\blang\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const localeMatch = /\blocale\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const lang = (langMatch?.[1] ?? "json").toLowerCase();
    const isYaml = lang === "yaml" || lang === "yml";

    let parsed: unknown;
    try {
      parsed = isYaml ? yaml.load(body) : JSON.parse(stripJsonComments(body));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;

    if (localeMatch?.[1]) {
      const locale = localeMatch[1].trim();
      const flat: Array<{ key: string; leafKey: string; value: string }> = [];
      flattenObject(parsed as Record<string, unknown>, "", flat);
      const entries = attachLineNumbers(body, flat, filePath);
      const target = byLocale.get(locale) ?? new Map<string, ParsedLocaleEntry>();
      for (const [k, v] of entries.entries()) {
        target.set(k, { ...v, line: v.line + lineOffset });
      }
      byLocale.set(locale, target);
    } else {
      // Top-level keys are locale codes: `{ "en": { ... }, "zh-CN": { ... } }`
      for (const [locale, subtree] of Object.entries(parsed as Record<string, unknown>)) {
        if (!subtree || typeof subtree !== "object" || Array.isArray(subtree)) continue;
        const flat: Array<{ key: string; leafKey: string; value: string }> = [];
        flattenObject(subtree as Record<string, unknown>, "", flat);
        const entries = attachLineNumbers(body, flat, filePath);
        const target = byLocale.get(locale) ?? new Map<string, ParsedLocaleEntry>();
        for (const [k, v] of entries.entries()) {
          target.set(k, { ...v, line: v.line + lineOffset });
        }
        byLocale.set(locale, target);
      }
    }
  }

  return byLocale;
}
