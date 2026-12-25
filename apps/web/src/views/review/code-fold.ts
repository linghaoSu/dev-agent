/**
 * Pure editor-style code folding for the review view diff & expanded unchanged lines.
 *
 * Computes foldable ranges over contiguous visible lines of a file (including
 * ranges that cross between an open diff hunk and adjacent expanded unchanged
 * lines, while breaking cleanly at unexpanded gaps, folded hunks, or other-unit
 * separators).
 *
 * Supports:
 * - Brace / bracket / paren blocks (`{ ... }`, `[ ... ]`, `( ... )`)
 * - Vue SFC blocks (`<template>`, `<script>`, `<style>`) and Vue / HTML / JSX
 *   component & element tags (including multi-line props and multi-line
 *   self-closing tags)
 * - Block comments (`/* ... *\/`, `<!-- ... -->`) and consecutive line-comment /
 *   `import` runs (≥ 3 lines)
 * - Indentation-based blocks (Python, YAML, Markdown, etc.)
 */

export interface CodeFoldRow {
  /** Stable key for this rendered row (e.g. hunk row key or gap line key). */
  key: string;
  /** Raw source text of the line. */
  text: string;
  /** 1-based line number on the primary side, used to detect contiguous runs. */
  lineNumber?: number;
  /** Row classification. */
  kind: "context" | "add" | "del" | "expanded";
  /** Explicit discontinuity before this row (e.g. an unexpanded gap or folded hunk). */
  breakBefore?: boolean;
}

export interface CodeFoldRange {
  /** Key of the opening row (remains visible with the fold chevron and pill). */
  startKey: string;
  /** Key of the last row hidden when this range is folded. */
  endKey: string;
  /** Index of `startKey` in the input `rows` array. */
  startIdx: number;
  /** Index of `endKey` in the input `rows` array (inclusive; rows `(startIdx, endIdx]` are hidden). */
  endIdx: number;
  /** Number of visual rows hidden when this range is folded (`endIdx - startIdx`). */
  hiddenCount: number;
}

export interface CodeFoldVisibility {
  /** Foldable ranges indexed by their opening row `startKey`. */
  startByKey: Map<string, CodeFoldRange>;
  /** Row keys currently hidden by one or more active folded ranges. */
  hiddenKeys: Set<string>;
  /** Active fold `startKey`s that hide `rowKey` (outermost first), for auto-unfolding on jump. */
  enclosingFolds: (rowKey: string) => string[];
}

const INDENT_EXTENSIONS = new Set([".py", ".yaml", ".yml", ".coffee", ".pug", ".sass", ".styl", ".nim", ".md", ".markdown"]);
const MARKUP_EXTENSIONS = new Set([".vue", ".html", ".htm", ".xml", ".svg", ".jsx", ".tsx", ".svelte", ".astro"]);
const VOID_HTML_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

function extensionOf(path: string): string {
  const base = path.split("/").pop()?.toLowerCase() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "";
}

function indentWidth(text: string): number {
  let cols = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === " ") cols += 1;
    else if (ch === "\t") cols += 2;
    else break;
  }
  return cols;
}

function isBlank(text: string): boolean {
  return text.trim() === "";
}

interface SegmentItem {
  /** Index in the caller's full `rows` array. */
  rowIndex: number;
  row: CodeFoldRow;
}

/**
 * Splits `rows` into contiguous segments where line numbers advance without gaps.
 * Deleted rows sitting between two consecutive new-side rows stay in the same
 * segment so folding an enclosing block hides those deleted rows too.
 */
function contiguousSegments(rows: readonly CodeFoldRow[]): SegmentItem[][] {
  const segments: SegmentItem[][] = [];
  let current: SegmentItem[] = [];
  let lastLine: number | undefined;
  let hasNonDel = false;

  const flush = () => {
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
    lastLine = undefined;
    hasNonDel = false;
  };

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.breakBefore) flush();
    if (row.kind !== "del") {
      if (hasNonDel && lastLine !== undefined && row.lineNumber !== undefined && row.lineNumber !== lastLine + 1) {
        flush();
      }
      current.push({ rowIndex: i, row });
      if (row.lineNumber !== undefined) lastLine = row.lineNumber;
      hasNonDel = true;
    } else {
      // Pure-deletion run (e.g. deleted file): also split on lineNumber discontinuity.
      if (!hasNonDel && lastLine !== undefined && row.lineNumber !== undefined && row.lineNumber !== lastLine + 1) {
        flush();
      }
      current.push({ rowIndex: i, row });
      if (!hasNonDel && row.lineNumber !== undefined) lastLine = row.lineNumber;
    }
  }
  flush();
  return segments;
}

interface CandidateRange {
  /** Index in the caller's `rows` array. */
  startIdx: number;
  /** Last hidden index in the caller's `rows` array (inclusive). */
  endIdx: number;
}

/**
 * Scans a segment's primary lines (non-del lines when present, otherwise del lines)
 * for brace/bracket/paren blocks, block comments, HTML/Vue/JSX tags, and
 * consecutive line-comment / import runs.
 */
function scanSyntaxRanges(segment: readonly SegmentItem[], ext: string): CandidateRange[] {
  const primary = segment.some((item) => item.row.kind !== "del")
    ? segment.filter((item) => item.row.kind !== "del")
    : segment;
  if (primary.length < 2) return [];

  const ranges: CandidateRange[] = [];
  const isMarkup = MARKUP_EXTENSIONS.has(ext);
  const isVue = ext === ".vue";

  const addRange = (startPrimaryIdx: number, endPrimaryIdx: number, keepClosingLine: boolean) => {
    const openRowIdx = primary[startPrimaryIdx]!.rowIndex;
    const closeRowIdx = primary[endPrimaryIdx]!.rowIndex;
    const lastHiddenIdx = keepClosingLine ? closeRowIdx - 1 : closeRowIdx;
    if (lastHiddenIdx > openRowIdx) {
      ranges.push({ startIdx: openRowIdx, endIdx: lastHiddenIdx });
    }
  };

  // Bracket stack for `{`, `[`, `(`
  const brackets: Array<{ close: string; idx: number }> = [];
  // Tag stack for Vue / HTML / JSX elements
  const tags: Array<{ name: string; idx: number }> = [];
  // Open multi-line start tag `<MyComp\n  :a="1"\n>` or `<MyComp\n  :a="1"\n/>`
  let openTagHeader: { name: string; startIdx: number } | null = null;
  // Vue SFC raw-text blocks (`<script>` / `<style>`) where `<` is JS/CSS, not a tag
  let rawBlockTag: string | null = null;

  let blockCommentStart: number | null = null; // `/* ... */`
  let htmlCommentStart: number | null = null; // `<!-- ... -->`
  let inTemplateString = false;

  // Consecutive single-line comments and imports
  let lineCommentRun: { start: number; end: number } | null = null;
  let importRun: { start: number; end: number } | null = null;

  const flushRuns = () => {
    if (lineCommentRun && lineCommentRun.end - lineCommentRun.start >= 2) {
      addRange(lineCommentRun.start, lineCommentRun.end, false);
    }
    lineCommentRun = null;
    if (importRun && importRun.end - importRun.start >= 2) {
      addRange(importRun.start, importRun.end, false);
    }
    importRun = null;
  };

  for (let p = 0; p < primary.length; p += 1) {
    const text = primary[p]!.row.text;
    const trimmed = text.trim();

    // Track consecutive single-line comment runs (`//` or `#` for non-markup)
    const isLineComment =
      blockCommentStart === null &&
      htmlCommentStart === null &&
      !inTemplateString &&
      (trimmed.startsWith("//") || (trimmed.startsWith("#") && !isMarkup && ext !== ".md" && ext !== ".markdown"));
    if (isLineComment) {
      if (lineCommentRun) lineCommentRun.end = p;
      else lineCommentRun = { start: p, end: p };
    } else if (lineCommentRun) {
      if (lineCommentRun.end - lineCommentRun.start >= 2) addRange(lineCommentRun.start, lineCommentRun.end, false);
      lineCommentRun = null;
    }

    // Track consecutive single-line `import ...` runs
    const isSingleLineImport =
      blockCommentStart === null &&
      htmlCommentStart === null &&
      !inTemplateString &&
      /^import\s+/.test(trimmed) &&
      !trimmed.endsWith("{") &&
      !trimmed.endsWith("(");
    if (isSingleLineImport) {
      if (importRun) importRun.end = p;
      else importRun = { start: p, end: p };
    } else if (importRun) {
      if (importRun.end - importRun.start >= 2) addRange(importRun.start, importRun.end, false);
      importRun = null;
    }

    // Character-by-character scan for comments, strings, tags, and brackets
    let quote: string | null = null;
    for (let c = 0; c < text.length; c += 1) {
      const ch = text[c]!;
      const next = text[c + 1] ?? "";

      // Inside HTML comment `<!-- ... -->`
      if (htmlCommentStart !== null) {
        if (text.startsWith("-->", c)) {
          if (p > htmlCommentStart) addRange(htmlCommentStart, p, false);
          htmlCommentStart = null;
          c += 2;
        }
        continue;
      }

      // Inside block comment `/* ... */`
      if (blockCommentStart !== null) {
        if (ch === "*" && next === "/") {
          if (p > blockCommentStart) addRange(blockCommentStart, p, false);
          blockCommentStart = null;
          c += 1;
        }
        continue;
      }

      // Inside template literal `` `...` ``
      if (inTemplateString) {
        if (ch === "\\") {
          c += 1;
        } else if (ch === "`") {
          inTemplateString = false;
        }
        continue;
      }

      // Inside single/double quoted string
      if (quote !== null) {
        if (ch === "\\") {
          c += 1;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }

      // Start of HTML comment
      if (isMarkup && text.startsWith("<!--", c)) {
        htmlCommentStart = p;
        c += 3;
        continue;
      }

      // Start of line comment `//` (outside markup template)
      if (ch === "/" && next === "/" && (!isMarkup || rawBlockTag !== null || ext === ".jsx" || ext === ".tsx")) {
        break;
      }

      // Start of block comment `/*`
      if (ch === "/" && next === "*" && (!isMarkup || rawBlockTag !== null || ext === ".jsx" || ext === ".tsx")) {
        blockCommentStart = p;
        c += 1;
        continue;
      }

      // Start of string
      if (ch === "'" || ch === "\"") {
        quote = ch;
        continue;
      }
      if (ch === "`" && (!isMarkup || rawBlockTag !== null || ext === ".jsx" || ext === ".tsx")) {
        inTemplateString = true;
        continue;
      }

      // If we are inside a multi-line opening tag `<MyComp\n  :prop="1"\n>`
      if (openTagHeader !== null) {
        if (ch === "/" && next === ">") {
          // Multi-line self-closing tag `<MyComp\n  ...\n/>`
          if (p > openTagHeader.startIdx) {
            addRange(openTagHeader.startIdx, p, true);
          }
          openTagHeader = null;
          c += 1;
          continue;
        }
        if (ch === ">") {
          const { name, startIdx } = openTagHeader;
          openTagHeader = null;
          if (!VOID_HTML_TAGS.has(name.toLowerCase())) {
            tags.push({ name, idx: startIdx });
            if (isVue && (name === "script" || name === "style")) {
              rawBlockTag = name;
            }
          }
          continue;
        }
      }

      // Markup / Vue / JSX tags
      if (isMarkup && ch === "<") {
        // Closing tag `</TagName>`
        const closeMatch = /^<\/([A-Za-z][A-Za-z0-9._:-]*)\s*>/.exec(text.slice(c));
        if (closeMatch) {
          const closeName = closeMatch[1]!;
          if (rawBlockTag !== null && closeName.toLowerCase() === rawBlockTag) {
            rawBlockTag = null;
          }
          if (rawBlockTag === null) {
            for (let t = tags.length - 1; t >= 0; t -= 1) {
              if (tags[t]!.name === closeName) {
                const opened = tags[t]!;
                tags.splice(t, tags.length - t);
                if (p > opened.idx) {
                  addRange(opened.idx, p, true);
                }
                break;
              }
            }
          }
          c += closeMatch[0].length - 1;
          continue;
        }

        // Opening tag `<TagName ...` (skip when inside Vue `<script>`/`<style>` raw block)
        if (rawBlockTag === null) {
          const prevChar = c > 0 ? text[c - 1]! : "";
          // Avoid TypeScript generics like `Array<Foo>` or `fn<T>()`
          const looksLikeGeneric = /[A-Za-z0-9_$\])]/.test(prevChar);
          if (!looksLikeGeneric) {
            const openMatch = /^<([A-Za-z][A-Za-z0-9._:-]*)(?=[\s/>]|$)/.exec(text.slice(c));
            if (openMatch) {
              const tagName = openMatch[1]!;
              openTagHeader = { name: tagName, startIdx: p };
              c += openMatch[0].length - 1;
              continue;
            }
          }
        }
      }

      // Brackets `{ ... }`, `[ ... ]`, `( ... )`
      if (ch === "{" || ch === "[" || ch === "(") {
        const close = ch === "{" ? "}" : ch === "[" ? "]" : ")";
        brackets.push({ close, idx: p });
      } else if (ch === "}" || ch === "]" || ch === ")") {
        for (let b = brackets.length - 1; b >= 0; b -= 1) {
          if (brackets[b]!.close === ch) {
            const opened = brackets[b]!;
            brackets.splice(b, brackets.length - b);
            if (p > opened.idx) {
              addRange(opened.idx, p, true);
            }
            break;
          }
        }
      }
    }
  }

  flushRuns();
  return ranges;
}

/**
 * Indentation-based folding for Python, YAML, Markdown, etc.
 * A non-blank line `i` folds through the last non-blank line `j > i` whose
 * intervening non-blank lines all have strictly greater indentation.
 */
function scanIndentRanges(segment: readonly SegmentItem[]): CandidateRange[] {
  const primary = segment.some((item) => item.row.kind !== "del")
    ? segment.filter((item) => item.row.kind !== "del")
    : segment;
  if (primary.length < 2) return [];

  const indents = primary.map((item) => (isBlank(item.row.text) ? -1 : indentWidth(item.row.text)));
  const ranges: CandidateRange[] = [];

  for (let i = 0; i < primary.length - 1; i += 1) {
    const baseIndent = indents[i]!;
    if (baseIndent < 0) continue;
    let lastChild = -1;
    for (let j = i + 1; j < primary.length; j += 1) {
      const childIndent = indents[j]!;
      if (childIndent < 0) continue;
      if (childIndent > baseIndent) {
        lastChild = j;
      } else {
        break;
      }
    }
    if (lastChild > i) {
      const openRowIdx = primary[i]!.rowIndex;
      const endRowIdx = primary[lastChild]!.rowIndex;
      if (endRowIdx > openRowIdx) {
        ranges.push({ startIdx: openRowIdx, endIdx: endRowIdx });
      }
    }
  }
  return ranges;
}

/**
 * Computes all foldable code ranges for a file's currently visible rows.
 * At most one range is emitted per `startIdx` (preferring the wider range).
 */
export function computeCodeFoldRanges(rows: readonly CodeFoldRow[], path: string): CodeFoldRange[] {
  if (rows.length < 2) return [];
  const ext = extensionOf(path);
  const indentPrimary = INDENT_EXTENSIONS.has(ext);
  const byStart = new Map<number, number>();

  const record = (candidate: CandidateRange) => {
    if (candidate.endIdx <= candidate.startIdx) return;
    const prev = byStart.get(candidate.startIdx);
    if (prev === undefined || candidate.endIdx > prev) {
      byStart.set(candidate.startIdx, candidate.endIdx);
    }
  };

  for (const segment of contiguousSegments(rows)) {
    if (indentPrimary) {
      for (const range of scanIndentRanges(segment)) record(range);
      for (const range of scanSyntaxRanges(segment, ext)) record(range);
    } else {
      for (const range of scanSyntaxRanges(segment, ext)) record(range);
    }
  }

  return [...byStart.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([startIdx, endIdx]) => ({
      startKey: rows[startIdx]!.key,
      endKey: rows[endIdx]!.key,
      startIdx,
      endIdx,
      hiddenCount: endIdx - startIdx,
    }));
}

/**
 * Resolves which rows are foldable, which rows are currently hidden by active
 * `foldedKeys`, and which active folds enclose any given row (for auto-unfold).
 */
export function resolveFoldVisibility(
  rows: readonly CodeFoldRow[],
  ranges: readonly CodeFoldRange[],
  foldedKeys: ReadonlySet<string>,
): CodeFoldVisibility {
  const startByKey = new Map<string, CodeFoldRange>();
  for (const range of ranges) {
    startByKey.set(range.startKey, range);
  }

  const activeRanges: CodeFoldRange[] = [];
  const hiddenKeys = new Set<string>();
  for (const range of ranges) {
    if (!foldedKeys.has(range.startKey)) continue;
    activeRanges.push(range);
    for (let i = range.startIdx + 1; i <= range.endIdx; i += 1) {
      hiddenKeys.add(rows[i]!.key);
    }
  }

  const indexByKey = new Map<string, number>();
  for (let i = 0; i < rows.length; i += 1) {
    indexByKey.set(rows[i]!.key, i);
  }

  const enclosingFolds = (rowKey: string): string[] => {
    const idx = indexByKey.get(rowKey);
    if (idx === undefined) return [];
    const result: string[] = [];
    for (const range of activeRanges) {
      if (idx > range.startIdx && idx <= range.endIdx) {
        result.push(range.startKey);
      }
    }
    return result;
  };

  return { startByKey, hiddenKeys, enclosingFolds };
}
