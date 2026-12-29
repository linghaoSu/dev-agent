/**
 * The diff text is coloured by
 * language, through the console's shared Shiki core (`code-block.tsx`).
 *
 *   - Only the text colour changes: add / del / inline-diff backgrounds stay,
 *     the colours are the review view's own `--diff-syn-*` tokens (AA on those
 *     backgrounds in both themes), not a Shiki theme's.
 *   - A file is highlighted whole: its new-side lines (context + added) as one
 *     text and its old-side lines (context + deleted) as another, so a
 *     multi-line string or a Vue template block is not cut at a hunk
 *     boundary; the tokens are then mapped back to each hunk row.
 *   - Off the render path: tokenized in chunks between macrotasks, memoized
 *     per view and file. A file over `SYNTAX_MAX_LINES` diff lines (§13 lazy
 *     budget), a language without a grammar, and the time until Shiki has
 *     loaded all keep the plain rendering.
 */

import type { DiffHunk, DiffLine } from "@ci-agent/shared";
import { hunkLines } from "@ci-agent/shared";

import { loadGrammar, resolveHighlightLanguage } from "../../components/ai-elements/code-block.tsx";

export type SyntaxKind = "keyword" | "type" | "function" | "string" | "comment" | "constant" | "punctuation" | "tag" | "attribute" | "plain-keyword" | "plain-comment";

/** A coloured run inside one line, `[start, end)` in UTF-16 units. */
export interface SyntaxSpan {
  start: number;
  end: number;
  kind: SyntaxKind;
}

/** hunkId → one entry per `hunkLines(hunk)` row; null where the line has nothing coloured. */
export type FileSyntax = Map<string, Array<SyntaxSpan[] | null>>;

/** §13 budget: files with more diff lines than this keep the plain rendering. */
export const SYNTAX_MAX_LINES = 3_000;
/**
 * From the first line longer than this, a text is not tokenized (it renders
 * uncoloured): TextMate patterns run per line, and a pathological one
 * backtracks in the length of the line (`grammar-patches.ts`). A backstop, not
 * the fix: real code rarely has such lines, minified bundles and generated
 * one-liners gain nothing from colour.
 */
export const SYNTAX_MAX_LINE_CHARS = 2_000;
/** A hover or preview snippet longer than this renders plain. */
export const SYNTAX_MAX_SNIPPET_CHARS = 20_000;
const CHUNK_LINES = 16;

// ---------------------------------------------------------------------------
// Language
// ---------------------------------------------------------------------------

const BASENAMES: Record<string, string> = { dockerfile: "dockerfile", makefile: "" };

/** Shiki grammar id for a repo path, by extension (`.vue` → `vue`); undefined keeps plain text. */
export function syntaxLanguage(path: string): string | undefined {
  const base = path.split("/").pop()?.toLowerCase() ?? "";
  if (base in BASENAMES) return resolveHighlightLanguage(BASENAMES[base]) ?? undefined;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return resolveHighlightLanguage(base.slice(dot + 1));
}

// ---------------------------------------------------------------------------
// Theme: scopes to sentinel colours, read back as kinds
// ---------------------------------------------------------------------------

const KIND_BY_COLOR: Record<string, SyntaxKind> = {
  "#000001": "keyword",
  "#000002": "type",
  "#000003": "function",
  "#000004": "string",
  "#000005": "comment",
  "#000006": "constant",
  "#000007": "punctuation",
  "#000008": "tag",
  "#000009": "attribute",
};
const COLOR_OF = Object.fromEntries(Object.entries(KIND_BY_COLOR).map(([color, kind]) => [kind, color])) as Record<SyntaxKind, string>;
const FOREGROUND = "#010101";

export function kindOfColor(color: string | undefined): SyntaxKind | null {
  return color ? (KIND_BY_COLOR[color.toLowerCase()] ?? null) : null;
}

/** Not a palette: each scope group gets a sentinel colour that `kindOfColor` turns into a CSS class. */
export const DIFF_THEME = {
  name: "rv-diff",
  type: "dark" as const,
  colors: { "editor.foreground": FOREGROUND, "editor.background": "#000000" },
  fg: FOREGROUND,
  bg: "#000000",
  settings: [
    { settings: { foreground: FOREGROUND } },
    { scope: ["comment", "punctuation.definition.comment", "string.quoted.docstring.multi"], settings: { foreground: COLOR_OF.comment } },
    { scope: ["string", "string.quoted", "string.template", "string.regexp", "markup.inline.raw", "punctuation.definition.string"], settings: { foreground: COLOR_OF.string } },
    { scope: ["constant.numeric", "constant.language", "constant.character", "variable.language", "support.constant"], settings: { foreground: COLOR_OF.constant } },
    {
      scope: ["keyword", "storage", "storage.type", "storage.modifier", "keyword.operator.new", "keyword.operator.expression", "keyword.control", "keyword.operator.word"],
      settings: { foreground: COLOR_OF.keyword },
    },
    { scope: ["keyword.operator", "punctuation", "meta.brace", "punctuation.separator", "punctuation.terminator", "punctuation.accessor"], settings: { foreground: COLOR_OF.punctuation } },
    { scope: ["keyword.operator.new", "keyword.operator.expression", "keyword.operator.word"], settings: { foreground: COLOR_OF.keyword } },
    {
      scope: ["entity.name.type", "entity.name.class", "entity.other.inherited-class", "support.type", "support.class", "storage.type.go", "entity.name.namespace"],
      settings: { foreground: COLOR_OF.type },
    },
    { scope: ["entity.name.function", "support.function", "meta.function-call entity.name.function", "variable.function"], settings: { foreground: COLOR_OF.function } },
    { scope: ["entity.name.tag", "punctuation.definition.tag"], settings: { foreground: COLOR_OF.tag } },
    { scope: ["entity.other.attribute-name"], settings: { foreground: COLOR_OF.attribute } },
    { scope: ["meta.embedded", "source.ts.embedded", "string.template meta.embedded", "meta.template.expression"], settings: { foreground: FOREGROUND } },
  ],
};

// ---------------------------------------------------------------------------
// File → side texts → rows (pure)
// ---------------------------------------------------------------------------

export interface SideTexts {
  /** Context and added lines, in file order. */
  newLines: string[];
  /** Context and deleted lines, in file order. */
  oldLines: string[];
  /** For each hunk row: which side and which index of that side it reads its colours from. */
  slots: Map<string, Array<{ side: "new" | "old"; index: number }>>;
}

/** A context line takes the new side's colours; a deleted line the old side's. */
export function sideTexts(hunks: readonly DiffHunk[]): SideTexts {
  const newLines: string[] = [];
  const oldLines: string[] = [];
  const slots = new Map<string, Array<{ side: "new" | "old"; index: number }>>();
  for (const hunk of hunks) {
    const rows: Array<{ side: "new" | "old"; index: number }> = [];
    for (const line of hunkLines(hunk)) {
      if (line.kind !== "add") oldLines.push(line.text);
      if (line.kind === "del") {
        rows.push({ side: "old", index: oldLines.length - 1 });
      } else {
        newLines.push(line.text);
        rows.push({ side: "new", index: newLines.length - 1 });
      }
    }
    slots.set(hunk.hunkId, rows);
  }
  return { newLines, oldLines, slots };
}

export function mapSyntax(texts: SideTexts, newSpans: ReadonlyArray<SyntaxSpan[]>, oldSpans: ReadonlyArray<SyntaxSpan[]>): FileSyntax {
  const result: FileSyntax = new Map();
  for (const [hunkId, rows] of texts.slots) {
    result.set(
      hunkId,
      rows.map(({ side, index }) => {
        const spans = (side === "new" ? newSpans : oldSpans)[index];
        return spans && spans.length > 0 ? spans : null;
      }),
    );
  }
  return result;
}

/** Shiki's tokens of one line as spans; uncoloured runs dropped, neighbours of one kind merged. */
export function spansOfTokens(tokens: ReadonlyArray<{ content: string; color?: string }>): SyntaxSpan[] {
  const spans: SyntaxSpan[] = [];
  let position = 0;
  for (const token of tokens) {
    const start = position;
    position += token.content.length;
    const kind = kindOfColor(token.color);
    if (!kind || token.content.length === 0) continue;
    const last = spans[spans.length - 1];
    if (last && last.kind === kind && last.end === start) last.end = position;
    else spans.push({ start, end: position, kind });
  }
  return spans;
}

const PLAIN_KEYWORDS = /\b(return|func|for|if|else|const|let|var|export|import|async|await|function|class|def|throw|new)\b/g;

/** The console's earlier minimal highlighting (dim comments, weight keywords), kept where Shiki does not colour. */
export function plainSyntax(text: string): SyntaxSpan[] {
  if (/^\s*(\/\/|#)/.test(text)) return [{ start: 0, end: text.length, kind: "plain-comment" }];
  return [...text.matchAll(PLAIN_KEYWORDS)].map((match) => ({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, kind: "plain-keyword" as const }));
}

export function fileLineCount(hunks: readonly DiffHunk[]): number {
  return hunks.reduce((sum, hunk) => sum + hunkLines(hunk).length, 0);
}

// ---------------------------------------------------------------------------
// Highlighting (async, memoized)
// ---------------------------------------------------------------------------

type Highlighter = Awaited<ReturnType<typeof loadGrammar>>;

let themeLoaded: Promise<void> | undefined;
function withTheme(highlighter: Highlighter): Promise<Highlighter> {
  themeLoaded ??= Promise.resolve(highlighter.loadTheme(DIFF_THEME as never)).then(() => undefined);
  return themeLoaded.then(() => highlighter);
}

const macrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Lines of one text as spans, tokenized `CHUNK_LINES` at a time so a long file
 * never blocks a frame for long. Tokenizing stops at the first line over
 * `SYNTAX_MAX_LINE_CHARS`: that line and every line after it stay uncoloured,
 * since the grammar state the long line would have left (an opened comment or
 * template string) is unknown, and guessing it colours code as comment.
 */
async function tokenizeLines(highlighter: Highlighter, lang: string, lines: readonly string[]): Promise<SyntaxSpan[][]> {
  const result: SyntaxSpan[][] = [];
  const longLine = lines.findIndex((line) => line.length > SYNTAX_MAX_LINE_CHARS);
  const end = longLine < 0 ? lines.length : longLine;
  let grammarState: unknown;
  for (let start = 0; start < end; start += CHUNK_LINES) {
    if (start > 0) await macrotask();
    const chunk = lines.slice(start, Math.min(start + CHUNK_LINES, end)).join("\n");
    const tokens = highlighter.codeToTokens(chunk, { lang, theme: "rv-diff", ...(grammarState ? { grammarState: grammarState as never } : {}) });
    grammarState = tokens.grammarState;
    for (const line of tokens.tokens) result.push(spansOfTokens(line));
  }
  while (result.length < lines.length) result.push([]);
  return result;
}

const fileCache = new Map<string, Promise<FileSyntax | null>>();
const resolvedFiles = new Map<string, FileSyntax | null>();
const CACHE_LIMIT = 300;

/** The file's colours if already computed (a folded file opened again draws coloured at once); undefined otherwise. */
export function peekFileSyntax(key: string): FileSyntax | null | undefined {
  return resolvedFiles.get(key);
}

/**
 * The file's colours, or null when it stays plain (no grammar, over budget, Shiki failed).
 * `key` names the content (view, file, line count): polling hands in new objects for the same lines.
 */
export function highlightFile(key: string, path: string, hunks: readonly DiffHunk[]): Promise<FileSyntax | null> {
  const cached = fileCache.get(key);
  if (cached) return cached;
  const lang = syntaxLanguage(path);
  const pending =
    !lang || fileLineCount(hunks) > SYNTAX_MAX_LINES
      ? Promise.resolve(null)
      // A cached grammar would otherwise tokenize the first chunk in the click handler's microtasks.
      : macrotask()
          .then(() => loadGrammar(lang))
          .then(withTheme)
          .then(async (highlighter) => {
            const texts = sideTexts(hunks);
            const newSpans = await tokenizeLines(highlighter, lang, texts.newLines);
            const oldSpans = texts.oldLines.length > 0 ? await tokenizeLines(highlighter, lang, texts.oldLines) : [];
            return mapSyntax(texts, newSpans, oldSpans);
          })
          .then((syntax) => {
            if (resolvedFiles.size >= CACHE_LIMIT) resolvedFiles.delete(resolvedFiles.keys().next().value!);
            resolvedFiles.set(key, syntax);
            return syntax;
          })
          .catch(() => {
            fileCache.delete(key);
            return null;
          });
  if (fileCache.size >= CACHE_LIMIT) fileCache.delete(fileCache.keys().next().value!);
  fileCache.set(key, pending);
  return pending;
}

const snippetCache = new Map<string, Promise<SyntaxSpan[][] | null>>();

/** A hover card's signature, coloured with the same theme. */
export function highlightSnippet(text: string, lang: string): Promise<SyntaxSpan[][] | null> {
  const key = `${lang}\n${text}`;
  const cached = snippetCache.get(key);
  if (cached) return cached;
  const resolved = resolveHighlightLanguage(lang);
  const pending =
    !resolved || text.length > SYNTAX_MAX_SNIPPET_CHARS
    ? Promise.resolve(null)
    : loadGrammar(resolved)
        .then(withTheme)
        .then((highlighter) => tokenizeLines(highlighter, resolved, text.split("\n")))
        .catch(() => {
          snippetCache.delete(key);
          return null;
        });
  if (snippetCache.size >= CACHE_LIMIT) snippetCache.delete(snippetCache.keys().next().value!);
  snippetCache.set(key, pending);
  return pending;
}

/** `text.slice(start, end)` cut at the spans' boundaries, each part with its kind (if any). */
export function syntaxSegments(text: string, spans: readonly SyntaxSpan[], start = 0, end = text.length): Array<{ text: string; kind?: SyntaxKind }> {
  const parts: Array<{ text: string; kind?: SyntaxKind }> = [];
  let cursor = start;
  for (const span of [...spans].sort((left, right) => left.start - right.start)) {
    const from = Math.max(span.start, cursor);
    const to = Math.min(span.end, end);
    if (to <= from) continue;
    if (from > cursor) parts.push({ text: text.slice(cursor, from) });
    parts.push({ text: text.slice(from, to), kind: span.kind });
    cursor = to;
  }
  if (cursor < end) parts.push({ text: text.slice(cursor, end) });
  return parts;
}

/** The colours of a row, the plain fallback when the file has none. */
export function rowSyntax(syntax: FileSyntax | null, hunkId: string, row: number, line: DiffLine): SyntaxSpan[] {
  if (!syntax) return plainSyntax(line.text);
  return syntax.get(hunkId)?.[row] ?? [];
}
