import type { DiffFile, DiffHunk, DiffLine, HunkRef } from "@ci-agent/shared";
import { DEFAULT_TRIVIA_EXTENSIONS, DEFAULT_TRIVIA_MAX_FILE_BYTES, hunkLines, triviaEligible, yamlDocumentsEqual } from "@ci-agent/shared";

/**
 * §13.3 of docs/design/review-view-design.md: deterministic hints for hunks
 * that only change whitespace, only reflow code, or move it elsewhere. The
 * server decides these while computing the DiffSnapshot; the agent only sees
 * the result in its manifest and the console uses it to fold or badge hunks.
 *
 *   - whitespace: as many deleted as added lines, pairwise equal once the
 *     whitespace outside string and template literals is removed — what
 *     `git diff -w` would not show, minus changes inside literals;
 *   - format: the deleted lines joined equal the added lines joined, once the
 *     whitespace outside literals is removed — rewrapped arguments, a bracket
 *     on its own line;
 *   - moved: a run of at least `MOVED_MIN_LINES` consecutive non-blank deleted
 *     lines reappears as consecutive added lines in another hunk, possibly in
 *     another file, after whitespace outside literals is normalized; at least
 *     `MOVED_MIN_LINES` of them must name something (not brackets and
 *     punctuation alone, like `}` / `});`). When every non-blank
 *     changed line of a hunk is paired that way the hunk is `moved` and gets
 *     `movedFrom` / `movedTo`; when only some are, those lines get `moved`
 *     and the hunk keeps no trivia.
 *
 * Interpretation choices the design leaves open:
 *
 *   - "Whitespace" means whitespace outside string and template literals
 *     ('…', "…", `…`, escapes honoured): inside one it is content, so
 *     `"a b"` → `"ab"` is a real change. A changed line that starts or ends
 *     inside a literal (an unclosed quote, a multi-line string) gets no
 *     whitespace / format mark, and pairs as a move only with an identical
 *     line — a hint is given only when no behaviour can have changed.
 *   - Whitespace that keeps two tokens apart is not layout either: between
 *     two identifier characters (`typeof x` / `typeofx`) or two operator
 *     characters (`a + +b` / `a ++b`) it stays as one space, line breaks
 *     included; next to brackets, commas, semicolons and quotes it goes.
 *     Whitespace / format and moves all compare this same shape.
 *   - Format is not given when either side breaks a line where automatic
 *     semicolon insertion acts: after `return`, `throw`, `break`, `continue`,
 *     `yield` or `async` at a line end, or before a line starting `++` / `--`.
 *   - Blank lines never pair and never block a hunk from being `moved`; a
 *     moved block usually drags a blank separator along.
 *   - A move within the same hunk is not a move: that is re-indentation next
 *     to a real change (wrapping code in an `if`), which is not "elsewhere".
 *   - Whitespace / format hunks and generated files take no part in move
 *     pairing, and a hunk cut by `REVIEW_VIEW_MAX_FILE_LINES` gets no trivia,
 *     because what is missing could change the verdict.
 *   - Comments are prose, not code: in `// …` and `/* … *\/` (carried across
 *     lines like a template literal, and guessed for a ` * …` line when the
 *     hunk starts inside a block) quotes open no literal. A `//` or `/*` after
 *     another `/` on the line may sit in a regular expression: no mark. A
 *     line comment keeps its line break — joining it would comment out the
 *     next line.
 *   - Format ignores a single trailing comma right before `)`, `]` or `}`
 *     (`severity: string,` / `): {` → `severity: string): {`); every other
 *     comma is a token.
 *
 * §13.9 adds, per hunk:
 *
 *   - reindent: between context lines with substance, the old and new
 *     sides are aligned by longest common subsequence of their shapes (a
 *     bracket-only context line may slide, see `markReindents`); each
 *     deleted / added pair gets `reindent` and its partner's line number.
 *     A stretch of consecutive pairs is kept only when it holds
 *     a line with substance: blank and bracket-only lines (`}`, `</div>`)
 *     ride along but never pair on their own. In a whitespace hunk every
 *     deleted line pairs with the added line at the same index;
 *   - wrap: after moves, a hunk with reindented pairs and at least one but at
 *     most as many other non-blank changed lines (the wrapper: `<div>` …
 *     `</div>`, `if (…) {` … `}`) is `wrap`, with both counts.
 *   - Reindented lines take no part in move pairing: re-indentation in place
 *     is the closer explanation.
 */

/** §13.3: shortest run of non-blank lines that counts as moved. */
export const MOVED_MIN_LINES = 3;

/** Candidate start positions tried per deleted line; bounds the work on repetitive code (`}` runs). */
const MAX_MOVE_CANDIDATES = 64;

/** §13.9: deleted × added lines of one changed block above which reindent pairing is skipped. */
const MAX_REINDENT_CELLS = 4_000_000;

/**
 * Sets `trivia`, `movedFrom`, `movedTo` on hunks and `moved` on lines, in
 * place. `hunkId`s must already be assigned. Any earlier marks are replaced.
 */
export interface AnnotateTriviaOptions {
  /** `REVIEW_VIEW_TRIVIA_EXTENSIONS`; defaults to `DEFAULT_TRIVIA_EXTENSIONS`. */
  extensions?: readonly string[];
  /**
   * Whole files by path (`newPath ?? oldPath`): `old` at baseSha, `new` at
   * headSha, null where the file does not exist. YAML and Vue files are only
   * judged with theirs (§13.3 table).
   */
  fileContents?: ReadonlyMap<string, { old: string | null; new: string | null }>;
  /** `REVIEW_VIEW_TRIVIA_MAX_FILE_BYTES`: a larger file counts as unread. */
  maxFileBytes?: number;
}

export function annotateDiffTrivia(files: DiffFile[], options: AnnotateTriviaOptions = {}): void {
  const extensions = options.extensions ?? DEFAULT_TRIVIA_EXTENSIONS;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_TRIVIA_MAX_FILE_BYTES;
  const movable: DiffHunk[] = [];
  const reindented: DiffHunk[] = [];
  for (const file of files) {
    const path = file.newPath ?? file.oldPath ?? "";
    // §13.3「判定原则」: only file types on the allow-list are judged at all.
    const eligible = triviaEligible(path, extensions);
    const lower = path.toLowerCase();
    const stored = options.fileContents?.get(path);
    const within = (text: string | null | undefined) => (typeof text === "string" && Buffer.byteLength(text) <= maxFileBytes ? text : null);
    const contents = { old: within(stored?.old), new: within(stored?.new) };
    // YAML: indentation is syntax, so nothing is layout unless both versions load to the same documents.
    const yamlFile = lower.endsWith(".yaml") || lower.endsWith(".yml");
    const yamlEqual = yamlFile && contents.old !== null && contents.new !== null && yamlDocumentsEqual(contents.old, contents.new);
    const vue = lower.endsWith(".vue") ? { old: contents.old === null ? null : vueLayout(contents.old), new: contents.new === null ? null : vueLayout(contents.new) } : null;
    // Where hunks start inside a literal or comment is known from the whole file only. Once texts
    // are being read (computeDiffSnapshot always does), a file whose text is missing is not judged.
    const syntax = syntaxOf(path);
    const lexed = eligible && !vue && !yamlFile;
    const states = {
      old: lexed && contents.old !== null ? fileStates(contents.old.split("\n"), syntax) : null,
      new: lexed && contents.new !== null ? fileStates(contents.new.split("\n"), syntax) : null,
    };
    for (const hunk of file.hunks) {
      clearTrivia(hunk);
      if (!eligible || !isComplete(hunk) || (yamlFile && !yamlEqual)) {
        continue;
      }
      if (vue) {
        const resolved = resolveVueHunk(hunk, vue);
        if (!resolved) continue;
        hunkSyntax.set(hunk, resolved.syntax);
        if (resolved.verbatim.size > 0) hunkVerbatim.set(hunk, resolved.verbatim);
        if (resolved.start) hunkStart.set(hunk, resolved.start);
      } else {
        const needsOld = hunk.oldLines > 0;
        const needsNew = hunk.newLines > 0;
        if (lexed && options.fileContents && ((needsOld && !states.old) || (needsNew && !states.new))) {
          continue;
        }
        hunkSyntax.set(hunk, syntax);
        if (states.old || states.new) {
          hunkStart.set(hunk, { old: states.old?.[hunk.oldStart] ?? IN_CODE, new: states.new?.[hunk.newStart] ?? IN_CODE });
        }
      }
      // A changed line that cannot be split safely (in a multi-line template, after a code `/`)
      // leaves the hunk without whitespace / format / reindent / wrap. Moves still pair such a
      // line, but only with a line written exactly the same: nothing is normalized there.
      const shapes = lineShapes(hunk);
      if (hunkLines(hunk).some((line, position) => line.kind !== "context" && shapes[position] === undefined)) {
        if (!file.generated && !file.binary) {
          movable.push(hunk);
        }
        continue;
      }
      const trivia = formattingTrivia(hunk);
      if (trivia) {
        hunk.trivia = trivia;
        if (trivia === "whitespace") {
          markReindentInOrder(hunk);
        }
        continue;
      }
      if (markReindents(hunk)) {
        reindented.push(hunk);
      }
      if (!file.generated && !file.binary) {
        movable.push(hunk);
      }
    }
  }
  annotateMoves(movable);
  for (const hunk of reindented) {
    annotateWrap(hunk);
  }
}

// ---------------------------------------------------------------------------
// Vue single-file components (§13.3 table)
// ---------------------------------------------------------------------------

interface VueBlock {
  kind: "template" | "script" | "style";
  lang: string;
  /** 1-based line numbers of the opening and closing tag lines. */
  open: number;
  close: number;
}

interface VueLayout {
  lines: string[];
  blocks: VueBlock[];
  /**
   * Template lines whose whitespace is content: inside `<pre>`, `<textarea>`
   * or a `v-pre` element (opening and closing lines included), or starting
   * inside a multi-line attribute value or `{{ … }}` expression.
   */
  verbatim: ReadonlySet<number>;
}

const VUE_OPEN = /^<(template|script|style)(\s[^>]*)?>\s*$/;
const VERBATIM_TAG = /<(pre|textarea)(?=[\s>])/i;

/** Top-level blocks: an opening tag alone on a line at column 0, closed the same way. */
function vueLayout(text: string): VueLayout {
  const lines = text.split("\n");
  const blocks: VueBlock[] = [];
  let current: { kind: VueBlock["kind"]; lang: string; open: number } | null = null;
  lines.forEach((line, index) => {
    if (!current) {
      const match = VUE_OPEN.exec(line);
      if (match) {
        const kind = match[1] as VueBlock["kind"];
        const lang = /\slang\s*=\s*["']([^"']+)["']/.exec(match[2] ?? "")?.[1]?.toLowerCase() ?? (kind === "template" ? "html" : kind === "script" ? "js" : "css");
        current = { kind, lang, open: index + 1 };
      }
    } else if (new RegExp(`^</${current.kind}>\\s*$`).test(line)) {
      blocks.push({ ...current, close: index + 1 });
      current = null;
    }
  });
  const verbatim = new Set<number>();
  for (const block of blocks.filter((item) => item.kind === "template")) {
    // A line that starts inside an attribute value or a `{{ … }}` expression continues it:
    // its leading whitespace is content (`title="hello` / `  world"`).
    let inTag = false;
    let quote: string | null = null;
    let mustache = false;
    for (let number = block.open + 1; number < block.close; number += 1) {
      const line = lines[number - 1]!;
      if (quote !== null || mustache) verbatim.add(number);
      for (let i = 0; i < line.length; i += 1) {
        const char = line[i]!;
        if (mustache) {
          if (line.startsWith("}}", i)) {
            mustache = false;
            i += 1;
          }
        } else if (quote !== null) {
          if (char === quote) quote = null;
        } else if (inTag) {
          if (char === '"' || char === "'") quote = char;
          else if (char === ">") inTag = false;
        } else if (line.startsWith("{{", i)) {
          mustache = true;
          i += 1;
        } else if (char === "<" && /[A-Za-z/!]/.test(line[i + 1] ?? "")) {
          inTag = true;
        }
      }
    }
    let open: { tag: string; depth: number } | null = null;
    for (let number = block.open + 1; number < block.close; number += 1) {
      const line = lines[number - 1]!;
      if (!open) {
        const tag = VERBATIM_TAG.exec(line)?.[1]?.toLowerCase() ?? (/\sv-pre(?=[\s>=/])/.test(line) ? /<([\w-]+)[^<]*\sv-pre/.exec(line)?.[1]?.toLowerCase() ?? "" : null);
        if (tag === null) continue;
        if (tag === "") {
          // `v-pre` on a tag whose name is not on this line: the rest of the block is verbatim.
          for (let rest = number; rest < block.close; rest += 1) verbatim.add(rest);
          break;
        }
        open = { tag, depth: 0 };
      }
      verbatim.add(number);
      const opens = line.match(new RegExp(`<${open.tag}(?=[\\s>/])`, "gi"))?.length ?? 0;
      const closes = line.match(new RegExp(`</${open.tag}\\s*>`, "gi"))?.length ?? 0;
      open.depth += opens - closes;
      if (open.depth <= 0) open = null;
    }
  }
  // Style: a line that starts inside a string (continued with a backslash) is content.
  for (const block of blocks.filter((item) => item.kind === "style")) {
    let quote: string | null = null;
    for (let number = block.open + 1; number < block.close; number += 1) {
      const line = lines[number - 1]!;
      if (quote !== null) verbatim.add(number);
      for (let i = 0; i < line.length; i += 1) {
        const char = line[i]!;
        if (quote !== null) {
          if (char === "\\") i += 1;
          else if (char === quote) quote = null;
        } else if (char === '"' || char === "'") {
          quote = char;
        }
      }
    }
  }
  return { lines, blocks, verbatim };
}

/**
 * The block every changed line of the hunk sits strictly inside, on its own
 * side — the same kind and language on both — and how it is read. Null when
 * a changed line is a block boundary or outside any block, when the hunk
 * spans blocks, when a side's file is missing, or for an unsupported language
 * (`lang="sass"`, `lang="pug"`).
 */
function resolveVueHunk(
  hunk: DiffHunk,
  layouts: { old: VueLayout | null; new: VueLayout | null },
): { syntax: Syntax; verbatim: Set<number>; start?: { old: LexState; new: LexState } } | null {
  let found: VueBlock | null = null;
  const verbatim = new Set<number>();
  for (const [position, line] of hunkLines(hunk).entries()) {
    const sides = line.kind === "context" ? (["old", "new"] as const) : line.kind === "del" ? (["old"] as const) : (["new"] as const);
    for (const side of sides) {
      const layout = layouts[side];
      const number = side === "old" ? line.oldLine! : line.newLine!;
      if (!layout) return null;
      if (layout.verbatim.has(number)) verbatim.add(position);
      if (line.kind === "context") continue;
      const block = layout.blocks.find((item) => item.open < number && number < item.close);
      if (!block) return null;
      if (found && (found.kind !== block.kind || found.lang !== block.lang)) return null;
      found ??= block;
    }
  }
  if (!found) return null;
  if (found.kind === "script") {
    const jsx = found.lang === "tsx" || found.lang === "jsx";
    if (!jsx && found.lang !== "ts" && found.lang !== "js") return null;
    const syntax = scriptSyntax(jsx);
    // The scan state at the hunk's first line, lexed from the top of its own side's script block.
    const startOf = (side: "old" | "new", first: number): LexState => {
      const layout = layouts[side];
      const block = layout?.blocks.find((item) => item.kind === "script" && item.open < first && first < item.close);
      if (!layout || !block) return IN_CODE;
      return fileStates(layout.lines.slice(0, block.close - 1), syntax, block.open + 1)[first] ?? IN_CODE;
    };
    return { syntax, verbatim, start: { old: startOf("old", hunk.oldStart), new: startOf("new", hunk.newStart) } };
  }
  if (found.kind === "style") {
    return ["css", "scss", "less"].includes(found.lang) ? { syntax: LINE_SYNTAX.style, verbatim } : null;
  }
  return found.lang === "html" ? { syntax: LINE_SYNTAX.markup, verbatim } : null;
}

function clearTrivia(hunk: DiffHunk): void {
  delete hunk.trivia;
  delete hunk.movedFrom;
  delete hunk.movedTo;
  delete hunk.wrap;
  for (const line of hunkLines(hunk)) {
    delete line.moved;
    delete line.reindent;
    delete line.reindentPair;
  }
}

/** The hunk still has every line its header announces. */
function isComplete(hunk: DiffHunk): boolean {
  let oldSide = 0;
  let newSide = 0;
  for (const line of hunkLines(hunk)) {
    if (line.kind !== "add") oldSide += 1;
    if (line.kind !== "del") newSide += 1;
  }
  return oldSide === hunk.oldLines && newSide === hunk.newLines;
}

// ---------------------------------------------------------------------------
// Literal-aware shapes
// ---------------------------------------------------------------------------

/**
 * Where a line scan stands: outside any literal (`quote` null), or inside a
 * '…', "…" or `…` literal; `braces` holds, per open `${` of a template, the
 * depth of `{` opened inside it.
 */
interface LexState {
  quote: '"' | "'" | "`" | null;
  braces: number[];
  /** Inside a `/*` comment that began at the start of a line. */
  comment: boolean;
}

const IN_CODE: LexState = { quote: null, braces: [], comment: false };

/** A comma outside literals and comments, in shapes: format may drop a trailing one. */
const COMMA = "\u0001";
/** A comma after `,`, `[` or `(`: an array hole. Its presence turns trailing-comma folding off. */
const HOLE = "\u0002";
/** Ends the shape of a line whose break falls in a comment (`//`, or inside `/* … *\/`): that break is not layout. */
const LINE_END = "\n";

/**
 * Format only: a single trailing comma right before `)`, `]` or `}` is
 * layout (prettier adds or drops it as it wraps). Not after `(`, `[` or
 * another comma — `[a,,]` has a hole that `[a,]` lacks — and never a comma
 * after a `/` on its line, which may be inside a regular expression.
 */
function withoutTrailingCommas(joined: string): string {
  if (joined.includes(HOLE)) {
    return joined;
  }
  return joined.replace(/(?<![\u0001[(])\u0001(?=[)\]}])/gu, "");
}

/**
 * Where a trailing comma is only ever layout: JavaScript and TypeScript. In
 * Python or Rust `(1,)` is a tuple and `(1)` is not.
 */
const TRAILING_COMMA_LAYOUT = /\.(?:[cm]?[jt]sx?)$/;

const isCode = (state: LexState) => state.quote === null && state.braces.length === 0;

const IDENTIFIER_CHAR = /[\p{L}\p{N}_$]/u;
const OPERATOR_CHAR = /[-+*/%&|^<>=!?:.]/;

/**
 * Whether whitespace between `before` and `after` keeps two tokens apart:
 * two identifier characters (`typeof x` / `typeofx`) or two operator
 * characters (`a + +b` / `a ++b`) would lex differently once joined.
 */
function glues(before: string, after: string): boolean {
  return (IDENTIFIER_CHAR.test(before) && IDENTIFIER_CHAR.test(after)) || (OPERATOR_CHAR.test(before) && OPERATOR_CHAR.test(after));
}

/** Shapes of consecutive lines as one: the line break is whitespace too, kept as a space where it keeps tokens apart. */
function joinShapes(shapes: string[]): string {
  return shapes.reduce((joined, shape) => {
    if (joined === "" || shape === "") return joined + shape;
    return glues(joined[joined.length - 1]!, shape[0]!) ? `${joined} ${shape}` : joined + shape;
  }, "");
}

/**
 * The line's shape: whitespace outside string and template literals is
 * removed, except that a run between two characters that `glues` keeps
 * becomes one space; literal text, escapes included, is kept as written.
 * `end` is the state after the line, so a caller can see a literal left
 * open (or one the line started inside).
 */
/**
 * Where `//` and `/* … *\/` are comments. Elsewhere they are code: Python's
 * `//` is floor division, and CSS `url(http://…)` is not a comment either.
 */
const C_STYLE_COMMENTS = /\.(?:[cm]?[jt]sx?|vue|svelte|java|kts?|scala|groovy|gradle|go|rs|c|h|cc|cpp|cxx|hpp|hh|cs|swift|dart|proto)$/;

/**
 * How a hunk is read (§13.3 table):
 *
 *   - `script`: JavaScript / TypeScript (also a Vue `<script>` block);
 *   - `json`;
 *   - `go`: raw strings in backticks, rune literals, no format (semicolons
 *     are inserted at line ends);
 *   - `yaml`: lines compared trimmed, gated on the whole file loading equal;
 *   - `markup`: a Vue `<template>` block, only line-leading indentation is layout;
 *   - `style`: a Vue `<style>` block (css / scss / less), only indentation and trailing blanks.
 */
type SyntaxKind = "script" | "json" | "go" | "yaml" | "markup" | "style";

interface Syntax {
  kind: SyntaxKind;
  comments: boolean;
  /** `.jsx` / `.tsx`: text between tags is content, so no format and no whitespace inside a line. */
  jsx: boolean;
  /** Line breaks may move (format). */
  format: boolean;
  /** A trailing comma before `)` / `]` / `}` is layout (JavaScript / TypeScript only). */
  trailingCommas: boolean;
}

/** A hunk passed without a path (unit tests, previews) is read as TypeScript. */
const SNIPPET_PATH = "snippet.ts";

function scriptSyntax(jsx: boolean): Syntax {
  return { kind: "script", comments: true, jsx, format: !jsx, trailingCommas: true };
}

const LINE_SYNTAX: Record<"yaml" | "markup" | "style", Syntax> = {
  yaml: { kind: "yaml", comments: false, jsx: false, format: true, trailingCommas: false },
  markup: { kind: "markup", comments: false, jsx: false, format: false, trailingCommas: false },
  style: { kind: "style", comments: false, jsx: false, format: false, trailingCommas: false },
};

function syntaxOf(path: string): Syntax {
  const lower = path.toLowerCase();
  if (lower.endsWith(".go")) return { kind: "go", comments: true, jsx: false, format: false, trailingCommas: false };
  if (lower.endsWith(".json")) return { kind: "json", comments: false, jsx: false, format: true, trailingCommas: false };
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return LINE_SYNTAX.yaml;
  if (TRAILING_COMMA_LAYOUT.test(lower)) return scriptSyntax(/\.[jt]sx$/.test(lower));
  return { kind: "script", comments: C_STYLE_COMMENTS.test(lower), jsx: false, format: true, trailingCommas: false };
}

/** Each hunk's syntax, set by `annotateDiffTrivia` so every scan of the hunk reads it the same way. */
const hunkSyntax = new WeakMap<object, Syntax>();
/** Positions in a Vue template hunk that sit inside `<pre>`, `<textarea>` or a `v-pre` element. */
const hunkVerbatim = new WeakMap<object, ReadonlySet<number>>();
/** The scan state at a hunk's first old / new line, from lexing the whole file (§13.3). */
const hunkStart = new WeakMap<object, { old: LexState; new: LexState }>();

/** `states[n]`: the scan state before line n (1-based) of `text`, lexed from the top. */
function fileStates(lines: readonly string[], syntax: Syntax, from = 1): LexState[] {
  const states: LexState[] = [];
  let state = IN_CODE;
  for (let number = from; number <= lines.length + 1; number += 1) {
    states[number] = state;
    if (number <= lines.length) state = lexLine(lines[number - 1]!, state, syntax, false).end;
  }
  return states;
}

function lexLine(text: string, start: LexState, syntax: Syntax, guess = true): { shape: string; end: LexState; unsafe: boolean } {
  let quote = start.quote;
  const braces = [...start.braces];
  let comment = start.comment;
  let shape = "";
  let pendingGap = false;
  let unsafe = false;
  // A code `/` that is no JSX tag slash: a regular expression cannot be told from a division,
  // so the line gets no mark, and a later `//` or `/*` may sit inside the expression.
  let slash = false;
  // The last code character on the line ("" before any): a comma after `,`, `[` or `(` makes a hole.
  let lastCode = "";
  const emit = (chunk: string) => {
    if (pendingGap && shape !== "" && glues(shape[shape.length - 1]!, chunk[0]!)) shape += " ";
    pendingGap = false;
    shape += chunk;
  };
  const emitCode = (chunk: string) => {
    emit(chunk);
    lastCode = chunk[chunk.length - 1]!;
  };
  const end = () => ({ quote, braces, comment });
  // A ` * …` line with no `/*` before it in the hunk: a block comment the hunk starts inside.
  // Guessed, so the state is not carried on unless the line itself stays open.
  // Read as code first: `* "a  b".length` continues a multiplication. Only a line that cannot
  // be code (an unclosed quote: `* the agent's turn`) is taken for the comment it looks like.
  const guessed = guess && syntax.comments && !comment && isCode(start) && /^\s*\*(?:\s|\/|$)/.test(text);
  if (guessed) {
    const asCode = lexLine(text, start, syntax, false);
    if (!asCode.unsafe && isCode(asCode.end)) {
      return asCode;
    }
    comment = true;
  }
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (comment) {
      // Comment text is compared as written (`/// <reference path="./a  b.d.ts" />` names a file);
      // only the indentation of a line that starts inside the comment is layout.
      if (text.startsWith("*/", i)) {
        shape += "*/";
        i += 1;
        comment = false;
      } else if (!(shape === "" && /\s/.test(char))) {
        shape += char;
      }
      continue;
    }
    if (quote === null) {
      if (/\s/.test(char)) {
        pendingGap = true;
      } else if (syntax.comments && char === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
        if (slash || braces.length > 0) {
          // Maybe inside a regular expression, maybe in an interpolation: no telling, so no mark —
          // and scanning goes on as code, so no comment state leaks into the next lines.
          unsafe = true;
          emit(char);
          continue;
        }
        if (text[i + 1] === "*") {
          comment = true;
          emit("/*");
          i += 1;
          continue;
        }
        // A line comment, as written, up to the line break — which is then no longer layout.
        emit("//");
        shape += text.slice(i + 2).trimEnd() + LINE_END;
        return { shape, end: end(), unsafe };
      } else if (char === "/") {
        // Only JavaScript has regular expression literals; Go, JSON have plain division.
        if (syntax.kind === "script" && text[i - 1] !== "<" && text[i + 1] !== ">") {
          slash = true;
          unsafe = true;
        }
        emitCode(char);
      } else if (char === '"' || char === "'" || char === "`") {
        quote = char;
        emit(char);
      } else if (char === ",") {
        // `[a, ,]` / `[a, /* x */ ,]`: a hole; its neighbours never fold as trailing commas.
        emitCode(lastCode === "" || lastCode === "," || lastCode === "[" || lastCode === "(" ? HOLE : COMMA);
        lastCode = ",";
      } else if (char === "{" && braces.length > 0) {
        braces[braces.length - 1]! += 1;
        emitCode(char);
      } else if (char === "}" && braces.length > 0) {
        if (braces[braces.length - 1] === 0) {
          braces.pop();
          quote = "`";
        } else {
          braces[braces.length - 1]! -= 1;
        }
        emitCode(char);
      } else {
        emitCode(char);
      }
      continue;
    }
    // Inside a literal: every character counts, whitespace included.
    if (syntax.kind === "go" && quote === "`") {
      // A Go raw string: no escapes, no interpolation, may span lines.
      if (char === "`") {
        quote = null;
        emitCode(char);
      } else {
        emit(char);
      }
      continue;
    }
    if (char === "\\") {
      // An escape, or a trailing backslash that continues the literal on the next line.
      emit(text.slice(i, i + 2));
      i += 1;
      if (i >= text.length) {
        return { shape, end: end(), unsafe };
      }
    } else if (char === quote) {
      quote = null;
      emitCode(char);
    } else if (quote === "`" && char === "$" && text[i + 1] === "{") {
      emit("${");
      i += 1;
      braces.push(0);
      quote = null;
    } else {
      emit(char);
    }
  }
  if (comment) {
    // The break ends inside a block comment: still a line terminator to automatic semicolon
    // insertion (`return /* a` / `b */ x;` returns undefined), so it is no more layout than a `//` one.
    shape = shape.trimEnd() + LINE_END;
    if (guessed) comment = false;
  }
  return { shape, end: end(), unsafe };
}

/**
 * Per position in `hunk.lines`, the line's literal-aware shape, or undefined
 * when the line starts or ends inside a literal (an unclosed quote, a
 * multi-line string): such a line cannot be split safely. Deleted lines are
 * scanned along the old side (with the context), added lines along the new
 * side, so a template opened on a context line is seen. Context lines are
 * shaped from the new side.
 */
function lineShapes(hunk: Pick<DiffHunk, "lines">, syntax: Syntax = hunkSyntax.get(hunk) ?? syntaxOf(SNIPPET_PATH)): Array<string | undefined> {
  const lines = hunkLines(hunk);
  if (syntax.kind === "yaml" || syntax.kind === "markup" || syntax.kind === "style") {
    // Line-based: no literal state to carry. YAML is gated on the whole file loading equal.
    const verbatim = hunkVerbatim.get(hunk);
    return lines.map((line, position) => {
      if (verbatim?.has(position)) return undefined;
      if (syntax.kind === "markup") return line.text.replace(/^\s+/, "");
      if (syntax.kind === "style") return line.text.trim();
      return line.text.trim().replace(/\s+/g, " ");
    });
  }
  const shapes: Array<string | undefined> = new Array(lines.length).fill(undefined);
  const start = hunkStart.get(hunk);
  for (const side of ["old", "new"] as const) {
    let state = start?.[side] ?? IN_CODE;
    lines.forEach((line, position) => {
      if (line.kind === (side === "old" ? "add" : "del")) {
        return;
      }
      const before = state;
      const { shape, end, unsafe } = lexLine(line.text, before, syntax);
      state = end;
      if (line.kind === "context" && side === "old") {
        return;
      }
      const safe = !unsafe && isCode(before) && isCode(end);
      // JSX text keeps its whitespace (`Hello  world`, `<pre>…</pre>`): in JSX files a line
      // compares as written, only its indentation and trailing blanks being layout.
      shapes[position] = safe ? (syntax.jsx ? line.text.trim() : shape) : undefined;
    });
  }
  return shapes;
}

/**
 * A line ending in a restricted-production keyword (comments and trailing
 * whitespace aside): automatic semicolon insertion ends the statement at the
 * break, so `return` / `x;` is not `return x;`. `obj.return` matches too;
 * that only costs a hint.
 */
const ASI_KEYWORD_END = /(?:^|[^\p{L}\p{N}_$])(?:return|throw|break|continue|yield|async)\s*(?:\/\/.*|\/\*.*\*\/\s*)?$/u;
/** A line starting with `++` / `--`: the break before it ends the statement, so `a` / `++b` is not `a++` / `b`. */
const ASI_UPDATE_START = /^\s*(?:\+\+|--)/;

/** Some break between consecutive lines of `texts` is one automatic semicolon insertion reads. */
function hasAsiBreak(texts: string[]): boolean {
  return texts.some((text, index) => index + 1 < texts.length && (ASI_KEYWORD_END.test(text) || ASI_UPDATE_START.test(texts[index + 1]!)));
}

/**
 * whitespace / format, or undefined. Whitespace inside string and template
 * literals is content, not layout: `"a b"` → `"ab"` is a real change. When
 * a changed line cannot be split safely, no mark — the diff stays plain.
 */
export function formattingTrivia(hunk: Pick<DiffHunk, "lines">, path?: string): "whitespace" | "format" | undefined {
  const syntax = path === undefined ? (hunkSyntax.get(hunk) ?? syntaxOf(SNIPPET_PATH)) : syntaxOf(path);
  const lines = hunkLines(hunk);
  const shapes = lineShapes(hunk, syntax);
  if (!lines.some((line) => line.kind !== "context")) {
    return undefined;
  }
  if (lines.some((line, position) => line.kind !== "context" && shapes[position] === undefined)) {
    return undefined;
  }
  // Each side whole, context included: a line that crossed a context line (`y()` moved past a
  // `}` into the block) changed the code even when its own text did not.
  const { oldSide, newSide } = sidesOf(lines, shapes);
  if (oldSide.length === newSide.length && oldSide.every((text, index) => text === newSide[index])) {
    return "whitespace";
  }
  // Format moves line breaks; one that automatic semicolon insertion reads may change meaning.
  const deletedText = lines.filter((line) => line.kind === "del").map((line) => line.text);
  const addedText = lines.filter((line) => line.kind === "add").map((line) => line.text);
  if (!syntax.format) {
    return undefined;
  }
  if (syntax.kind === "yaml") {
    // Flow and block styles: the same keys and values once indicators and flow punctuation go.
    // Only reached for a file whose two versions load to the same documents.
    const key = (texts: string[]) => texts.map((text) => text.trim().replace(/^(?:-\s+)+/, "")).join("").replace(/[\s{}[\],]/g, "");
    return key(oldSide) === key(newSide) ? "format" : undefined;
  }
  const layout = syntax.trailingCommas ? withoutTrailingCommas : (joined: string) => joined;
  if (
    layout(joinShapes(oldSide)) === layout(joinShapes(newSide)) &&
    !hasAsiBreak(deletedText) &&
    !hasAsiBreak(addedText)
  ) {
    return "format";
  }
  return undefined;
}

/**
 * The old side (context and deleted lines) and the new side (context and
 * added lines) as shapes, with their positions in `lines`. A context line
 * without a shape (inside a multi-line literal) stands as its own text: the
 * same on both sides, so it only holds its place.
 */
function sidesOf(lines: DiffLine[], shapes: Array<string | undefined>) {
  const oldPositions: number[] = [];
  const newPositions: number[] = [];
  lines.forEach((line, position) => {
    if (line.kind !== "add") oldPositions.push(position);
    if (line.kind !== "del") newPositions.push(position);
  });
  const shapeAt = (position: number) => shapes[position] ?? `\u0000${lines[position]!.text}`;
  return { oldPositions, newPositions, oldSide: oldPositions.map(shapeAt), newSide: newPositions.map(shapeAt) };
}

// ---------------------------------------------------------------------------
// reindent / wrap (§13.9)
// ---------------------------------------------------------------------------

/** Blank, or only brackets, `;` `,` and JSX closers: too common to pair on its own. */
const TRIVIAL_SHAPE = /^(?:[{}()[\];,\u0001\u0002>]|<\/[\p{L}\p{N}_$.:-]*>|<>|\/>)*$/u;

function pairUp(del: DiffLine, add: DiffLine): void {
  del.reindent = true;
  del.reindentPair = add.newLine!;
  add.reindent = true;
  add.reindentPair = del.oldLine!;
}

/**
 * A whitespace hunk: the two sides are equal line for line, so the k-th line
 * of the old side is the k-th of the new. Where that is a deleted and an
 * added line they pair; where one is a context line, an identical line slid.
 */
function markReindentInOrder(hunk: DiffHunk): void {
  const lines = hunkLines(hunk);
  const { oldPositions, newPositions } = sidesOf(lines, lineShapes(hunk));
  oldPositions.forEach((oldPosition, index) => {
    const newPosition = newPositions[index]!;
    if (lines[oldPosition]!.kind === "del" && lines[newPosition]!.kind === "add") {
      pairUp(lines[oldPosition]!, lines[newPosition]!);
    }
  });
}

/**
 * Pairs deleted and added lines that differ only in layout and reports
 * whether any pair was made.
 *
 * The hunk is cut at context lines with substance (anchors); between two
 * anchors the old side (context and deleted lines) is aligned with the new
 * side (context and added lines) by longest common subsequence of shapes.
 * A trivial context line (`</div>`, `}`) may slide — git often anchors a
 * wrapper's closing tag on the old closing tag — but only while one of its
 * two copies stays matched; when both drop out, a line moved past it (into
 * or out of a block), and the segment falls back to pairing within each
 * block of changed lines.
 */
function markReindents(hunk: DiffHunk): boolean {
  const lines = hunkLines(hunk);
  const shapes = lineShapes(hunk);
  const isAnchor = (position: number) => {
    const shape = shapes[position];
    return lines[position]!.kind === "context" && (shape === undefined || !TRIVIAL_SHAPE.test(shape));
  };
  const pairs: Array<[number, number]> = [];
  let start = 0;
  while (start < lines.length) {
    if (isAnchor(start)) {
      start += 1;
      continue;
    }
    let end = start;
    while (end < lines.length && !isAnchor(end)) end += 1;
    const segment = Array.from({ length: end - start }, (_, offset) => start + offset);
    pairs.push(...segmentPairs(lines, shapes, segment));
    start = end;
  }
  for (const [del, add] of pairs) {
    pairUp(lines[del]!, lines[add]!);
  }
  return pairs.length > 0;
}

/** Reindent pairs (`del`, `add` positions) within one segment between anchors. */
function segmentPairs(lines: DiffLine[], shapes: Array<string | undefined>, segment: number[]): Array<[number, number]> {
  const oldSide = segment.filter((position) => lines[position]!.kind !== "add");
  const newSide = segment.filter((position) => lines[position]!.kind !== "del");
  const matches = alignedRuns(oldSide, newSide, shapes, lines);
  if (matches) {
    const matchedOld = new Set(matches.map(([old]) => old));
    const matchedNew = new Set(matches.map(([, added]) => added));
    const slidAway = segment.some((position) => lines[position]!.kind === "context" && !matchedOld.has(position) && !matchedNew.has(position));
    if (!slidAway) {
      return reindentPairs(matches, lines, shapes);
    }
  }
  // Fallback: each block of changed lines on its own, context lines fixed.
  const pairs: Array<[number, number]> = [];
  let block: number[] = [];
  const flush = () => {
    const deleted = block.filter((position) => lines[position]!.kind === "del");
    const added = block.filter((position) => lines[position]!.kind === "add");
    pairs.push(...reindentPairs(alignedRuns(deleted, added, shapes, lines) ?? [], lines, shapes));
    block = [];
  };
  for (const position of segment) {
    if (lines[position]!.kind === "context") flush();
    else block.push(position);
  }
  flush();
  return pairs;
}

/**
 * Longest common subsequence of two position lists by shape (an undefined
 * shape never matches), as position pairs; undefined when the lists are too
 * large to align.
 */
function alignedRuns(
  oldSide: number[],
  newSide: number[],
  shapes: Array<string | undefined>,
  lines: DiffLine[],
): Array<[number, number]> | undefined {
  const rows = oldSide.length;
  const cols = newSide.length;
  if (rows * cols > MAX_REINDENT_CELLS) {
    return undefined;
  }
  const same = (i: number, j: number) => {
    const a = oldSide[i]!;
    const b = newSide[j]!;
    // A context line is its own partner; it is never matched to another context line's other copy.
    if (a === b) return true;
    if (lines[a]!.kind === "context" && lines[b]!.kind === "context") return false;
    return shapes[a] !== undefined && shapes[a] === shapes[b];
  };
  // suffix[i][j]: LCS length of oldSide[i..] and newSide[j..].
  const width = cols + 1;
  const suffix = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      suffix[i * width + j] = same(i, j)
        ? suffix[(i + 1) * width + j + 1]! + 1
        : Math.max(suffix[(i + 1) * width + j]!, suffix[i * width + j + 1]!);
    }
  }
  const matches: Array<[number, number]> = [];
  for (let i = 0, j = 0; i < rows && j < cols; ) {
    if (same(i, j) && suffix[i * width + j] === suffix[(i + 1) * width + j + 1]! + 1) {
      matches.push([oldSide[i]!, newSide[j]!]);
      i += 1;
      j += 1;
    } else if (suffix[(i + 1) * width + j]! >= suffix[i * width + j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return matches;
}

/**
 * The `del` / `add` matches worth keeping: matches are cut into stretches
 * adjacent on both sides, and a stretch counts only when one of its
 * deleted / added pairs is a line with substance.
 */
function reindentPairs(matches: Array<[number, number]>, lines: DiffLine[], shapes: Array<string | undefined>): Array<[number, number]> {
  const kept: Array<[number, number]> = [];
  let run: Array<[number, number]> = [];
  const nextOnSide = (from: number, to: number, kind: "add" | "del") => {
    // Adjacent on one side: nothing of that side lies between.
    for (let position = from + 1; position < to; position += 1) {
      if (lines[position]!.kind !== kind) return false;
    }
    return true;
  };
  const flush = () => {
    const changed = run.filter(([old, added]) => lines[old]!.kind === "del" && lines[added]!.kind === "add");
    if (changed.some(([old]) => !TRIVIAL_SHAPE.test(shapes[old]!))) {
      kept.push(...changed);
    }
    run = [];
  };
  for (const match of matches) {
    const last = run[run.length - 1];
    if (last && !(nextOnSide(last[0], match[0], "add") && nextOnSide(last[1], match[1], "del"))) flush();
    run.push(match);
  }
  flush();
  return kept;
}

/** After moves: an outer layer around reindented lines, when the rest of the hunk is no bigger than the inside. */
function annotateWrap(hunk: DiffHunk): void {
  if (hunk.trivia) {
    return;
  }
  let reindentedLines = 0;
  let changedLines = 0;
  for (const line of hunkLines(hunk)) {
    if (line.kind === "add" && line.reindent) reindentedLines += 1;
    else if (line.kind !== "context" && !line.reindent && !line.moved && line.text.trim() !== "") changedLines += 1;
  }
  if (changedLines >= 1 && changedLines <= reindentedLines) {
    hunk.trivia = "wrap";
    hunk.wrap = { reindentedLines, changedLines };
  }
}

// ---------------------------------------------------------------------------
// moved
// ---------------------------------------------------------------------------

/** A maximal stretch of consecutive `del` (or `add`) lines in one hunk, blank lines left out. */
interface Run {
  hunk: DiffHunk;
  /** Positions in `hunk.lines` of the run's non-blank lines. */
  positions: number[];
  /** Whitespace-normalized text of those lines. */
  texts: string[];
}

/**
 * Per position in `hunk.lines`, the text moves are matched on: the same
 * shape as whitespace / format use, or — for a line that cannot be split safely —
 * the line exactly as written, so it only pairs with an identical line.
 */
function moveTexts(hunk: DiffHunk): string[] {
  const shapes = lineShapes(hunk);
  return hunkLines(hunk).map((line, position) => shapes[position] ?? (line.text.trim() === "" ? "" : line.text));
}

function runsOf(hunk: DiffHunk, kind: "add" | "del"): Run[] {
  const runs: Run[] = [];
  let current: Run | undefined;
  const texts = moveTexts(hunk);
  hunkLines(hunk).forEach((line, position) => {
    // A reindented line stays where it was: it ends a run like a line of the other kind.
    if (line.kind !== kind || line.reindent) {
      current = undefined;
      return;
    }
    if (!current) {
      current = { hunk, positions: [], texts: [] };
      runs.push(current);
    }
    const text = texts[position]!;
    if (text !== "") {
      current.positions.push(position);
      current.texts.push(text);
    }
  });
  return runs.filter((run) => run.positions.length >= MOVED_MIN_LINES);
}

/**
 * A line worth calling moved names something: a letter, digit, `_` or `$`.
 * Lines of brackets and punctuation alone (`}`, `});`, `]`) close every block
 * alike, so three of them in a row in two places say nothing about a move.
 */
const MEANINGFUL = /[\p{L}\p{N}_$]/u;

function meaningfulLines(texts: readonly string[], start: number, length: number): number {
  let count = 0;
  for (let offset = 0; offset < length; offset += 1) if (MEANINGFUL.test(texts[start + offset]!)) count += 1;
  return count;
}

function shingle(texts: string[], start: number): string {
  return texts.slice(start, start + MOVED_MIN_LINES).join("\n");
}

interface MoveSegment {
  from: Run;
  fromStart: number;
  to: Run;
  toStart: number;
  length: number;
}

function annotateMoves(hunks: DiffHunk[]): void {
  const deletedRuns = hunks.flatMap((hunk) => runsOf(hunk, "del"));
  const addedRuns = hunks.flatMap((hunk) => runsOf(hunk, "add"));
  if (deletedRuns.length === 0 || addedRuns.length === 0) {
    return;
  }

  const index = new Map<string, Array<{ run: Run; start: number }>>();
  for (const run of addedRuns) {
    for (let start = 0; start + MOVED_MIN_LINES <= run.texts.length; start += 1) {
      const key = shingle(run.texts, start);
      const bucket = index.get(key);
      if (bucket) {
        bucket.push({ run, start });
      } else {
        index.set(key, [{ run, start }]);
      }
    }
  }

  const usedAdded = new Map<Run, Set<number>>();
  const segments: MoveSegment[] = [];
  // Deleted runs in snapshot order, greedily taking the longest unused match
  // at each position: deterministic, and every line pairs at most once.
  for (const from of deletedRuns) {
    let start = 0;
    while (start + MOVED_MIN_LINES <= from.texts.length) {
      let best: MoveSegment | undefined;
      for (const candidate of (index.get(shingle(from.texts, start)) ?? []).slice(0, MAX_MOVE_CANDIDATES)) {
        if (candidate.run.hunk === from.hunk) {
          continue;
        }
        const used = usedAdded.get(candidate.run);
        let length = 0;
        while (
          start + length < from.texts.length &&
          candidate.start + length < candidate.run.texts.length &&
          from.texts[start + length] === candidate.run.texts[candidate.start + length] &&
          !used?.has(candidate.start + length)
        ) {
          length += 1;
        }
        if (length >= MOVED_MIN_LINES && (!best || length > best.length) && meaningfulLines(from.texts, start, length) >= MOVED_MIN_LINES) {
          best = { from, fromStart: start, to: candidate.run, toStart: candidate.start, length };
        }
      }
      if (!best) {
        start += 1;
        continue;
      }
      const used = usedAdded.get(best.to) ?? new Set<number>();
      for (let offset = 0; offset < best.length; offset += 1) {
        used.add(best.toStart + offset);
      }
      usedAdded.set(best.to, used);
      segments.push(best);
      start += best.length;
    }
  }
  if (segments.length === 0) {
    return;
  }

  // Line-level partners, then decide per hunk whether the whole hunk moved.
  const partners = new Map<DiffHunk, Map<number, HunkRef>>();
  const partnerOf = (hunk: DiffHunk) => {
    let map = partners.get(hunk);
    if (!map) {
      map = new Map();
      partners.set(hunk, map);
    }
    return map;
  };
  for (const segment of segments) {
    for (let offset = 0; offset < segment.length; offset += 1) {
      const deletedPosition = segment.from.positions[segment.fromStart + offset]!;
      const addedPosition = segment.to.positions[segment.toStart + offset]!;
      partnerOf(segment.from.hunk).set(deletedPosition, newRef(segment.to.hunk, addedPosition));
      partnerOf(segment.to.hunk).set(addedPosition, oldRef(segment.from.hunk, deletedPosition));
    }
  }

  const wholeHunks = new Set<DiffHunk>();
  for (const [hunk, paired] of partners) {
    const texts = moveTexts(hunk);
    const changed = hunkLines(hunk)
      .map((line, position) => ({ line, position }))
      .filter(({ line, position }) => line.kind !== "context" && !line.reindent && texts[position] !== "");
    if (changed.every(({ position }) => paired.has(position))) {
      wholeHunks.add(hunk);
    } else {
      for (const [position, ref] of paired) {
        hunkLines(hunk)[position]!.moved = ref;
      }
    }
  }

  for (const hunk of wholeHunks) {
    hunk.trivia = "moved";
  }
  for (const segment of segments) {
    const fromStart = oldRef(segment.from.hunk, segment.from.positions[segment.fromStart]!);
    const toStart = newRef(segment.to.hunk, segment.to.positions[segment.toStart]!);
    if (wholeHunks.has(segment.to.hunk)) {
      segment.to.hunk.movedFrom = addRef(segment.to.hunk.movedFrom, fromStart);
    }
    if (wholeHunks.has(segment.from.hunk)) {
      segment.from.hunk.movedTo = addRef(segment.from.hunk.movedTo, toStart);
    }
  }
}

function oldRef(hunk: DiffHunk, position: number): HunkRef {
  return { hunkId: hunk.hunkId, line: hunkLines(hunk)[position]!.oldLine!, side: "old" };
}

function newRef(hunk: DiffHunk, position: number): HunkRef {
  return { hunkId: hunk.hunkId, line: hunkLines(hunk)[position]!.newLine!, side: "new" };
}

function addRef(refs: HunkRef[] | undefined, ref: HunkRef): HunkRef[] {
  const list = refs ?? [];
  if (!list.some((item) => item.hunkId === ref.hunkId && item.line === ref.line && item.side === ref.side)) {
    list.push(ref);
  }
  return list;
}
