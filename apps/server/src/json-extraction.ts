const FAILURE_RAW_PREVIEW_LENGTH = 2_000;

export interface JsonExtractionFailure {
  raw: string;
  error: string;
}

export interface JsonExtractionResult {
  candidates: unknown[];
  failures: JsonExtractionFailure[];
}

export interface ExtractJsonCandidatesOptions {
  /**
   * Include the whole trimmed input text as a parse attempt.
   * Default: false.
   */
  includeWhole?: boolean;
  /**
   * Include JSON found inside fenced ```json ... ``` code blocks.
   * Default: true.
   */
  includeFenced?: boolean;
  /**
   * Whether a fenced block requires a newline right after the opening
   * fence (and optional "json" tag) to be recognized. `reporter.ts`'s
   * original implementation required this; `auto-fix-decider.ts`'s did not.
   * Default: false (the more lenient behavior).
   */
  fenceRequiresNewline?: boolean;
  /**
   * Include candidates found by scanning for balanced top-level `{...}`
   * objects anywhere in the text (not just inside fences). This mirrors
   * `auto-fix-decider.ts`'s original `balancedJsonObjectCandidates`.
   * Default: false.
   */
  includeBalancedBraces?: boolean;
  /**
   * Controls the relative ordering of candidate sources in the returned
   * `candidates`/`failures` arrays. Defaults to
   * ["whole", "fenced", "balanced"].
   */
  order?: Array<"whole" | "fenced" | "balanced">;
}

const DEFAULT_ORDER: Array<"whole" | "fenced" | "balanced"> = ["whole", "fenced", "balanced"];

/**
 * Extracts candidate JSON values from free-form text (typically LLM output).
 *
 * This unifies the two previously-independent implementations that lived in
 * `reporter.ts` (`explicitJsonValues`) and `auto-fix-decider.ts`
 * (`jsonCandidates`). Both call sites had slightly different semantics
 * (whole-text vs. balanced-brace scanning, fence-newline strictness), so this
 * function is parametrized rather than picking one behavior — callers should
 * pass options that reproduce their original behavior exactly.
 *
 * Unlike the original implementations, parse failures are not silently
 * dropped: they are collected in `failures` (with the raw text truncated to
 * a reasonable preview length) for callers that want to log/report them.
 */
export function extractJsonCandidates(
  text: string,
  options: ExtractJsonCandidatesOptions = {},
): JsonExtractionResult {
  const {
    includeWhole = false,
    includeFenced = true,
    fenceRequiresNewline = false,
    includeBalancedBraces = false,
    order = DEFAULT_ORDER,
  } = options;

  const rawCandidatesBySource: Record<"whole" | "fenced" | "balanced", string[]> = {
    whole: includeWhole ? wholeTextCandidate(text) : [],
    fenced: includeFenced ? extractFencedJsonBlocks(text, { requireNewline: fenceRequiresNewline }) : [],
    balanced: includeBalancedBraces ? extractBalancedJsonObjects(text) : [],
  };

  const candidates: unknown[] = [];
  const failures: JsonExtractionFailure[] = [];

  for (const source of order) {
    for (const raw of rawCandidatesBySource[source]) {
      const parsed = parseJsonSafe(raw);
      if (parsed.ok) {
        candidates.push(parsed.value);
      } else {
        failures.push({ raw: truncateForFailure(raw), error: parsed.error });
      }
    }
  }

  return { candidates, failures };
}

function wholeTextCandidate(text: string): string[] {
  const trimmed = text.trim();
  return trimmed ? [trimmed] : [];
}

interface FenceToken {
  /** The language tag right after the opening ``` (e.g. "json", "typescript", "" for none). */
  lang: string;
  /** Raw (untrimmed) text between the opening and closing fence markers. */
  body: string;
  /** Whether a newline immediately follows the language tag (after any spaces/tabs). */
  hasNewlineAfterTag: boolean;
  /**
   * Whether this fence was terminated by a real (info-string-free) closing
   * ``` marker. `false` means the opening fence ran all the way to the end
   * of `text` with no valid close — `body` is "best effort" (everything
   * after the opening marker) rather than a properly delimited block.
   */
  closed: boolean;
}

/**
 * Scans `text` for ``` fenced code blocks as a sequence of paired open/close
 * markers, in document order. Unlike a single non-greedy regex, this never
 * lets one fence's closing marker double as the next fence's opening marker,
 * and it never lets an unrecognized language tag (e.g. "typescript") get
 * swallowed into an adjacent block's captured body — each ``` triples the
 * tokenizer scans is unambiguously either "opening a new fence" (when we are
 * outside one) or "closing the current fence" (when we are inside one).
 *
 * Closing-fence detection follows CommonMark: a closing fence marker must
 * not carry an info string (nothing but optional whitespace between the
 * ``` and the end of its line). A ``` line that *does* carry an info string
 * (e.g. ```json, ```typescript) can only ever be an *opening* fence. This
 * matters when a preceding fence was never properly closed (e.g. truncated
 * LLM output that opens ```typescript and never closes it): without this
 * distinction, the next legitimate ```json ... ``` block's opening marker
 * would be misread as the dangling fence's *closing* marker, and the real
 * JSON content would be swallowed whole into the unclosed block. Instead,
 * when the scanner finds an info-string-bearing ``` before any valid close,
 * it treats the current fence as unclosed — reporting it as a best-effort
 * token (`closed: false`, body spanning from its start to the reopen point)
 * so it still leaves a funnel trace — and resumes scanning from that marker
 * as a fresh opening fence, so the new fence's own content is never
 * swallowed into it.
 *
 * If an opening fence has no matching close anywhere in the rest of the
 * text (truncated output with no more ``` at all), it is likewise reported
 * as an unclosed token (`closed: false`) spanning to the end of the text,
 * rather than being silently discarded — so callers can at least surface it
 * as a failed candidate instead of the block vanishing with no funnel trace.
 */
function tokenizeFences(text: string): FenceToken[] {
  const tokens: FenceToken[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const openIdx = text.indexOf("```", cursor);
    if (openIdx === -1) {
      break;
    }
    let langEnd = openIdx + 3;
    while (langEnd < text.length && /[A-Za-z0-9_+-]/.test(text[langEnd] as string)) {
      langEnd += 1;
    }
    const lang = text.slice(openIdx + 3, langEnd);

    let afterTag = langEnd;
    while (afterTag < text.length && (text[afterTag] === " " || text[afterTag] === "\t")) {
      afterTag += 1;
    }
    // Accept CRLF as well as LF: agent transcripts that preserve Windows line
    // endings would otherwise look like "no newline after the language tag",
    // and the reporter's requireNewline path would drop an entirely valid
    // ```json block without leaving a funnel trace.
    const isCrLf = text[afterTag] === "\r" && text[afterTag + 1] === "\n";
    const hasNewlineAfterTag = text[afterTag] === "\n" || isCrLf;
    const bodyStart = hasNewlineAfterTag ? afterTag + (isCrLf ? 2 : 1) : langEnd;

    const close = findClosingFence(text, bodyStart);
    if (close === null) {
      // No valid (info-string-free) closing marker anywhere in the rest of
      // the text: the fence never closes. Report it rather than dropping it
      // silently, so a truncated ```json block still leaves a funnel trace.
      tokens.push({ lang, body: text.slice(bodyStart), hasNewlineAfterTag, closed: false });
      break;
    }
    if (close.isReopen) {
      // The next ``` marker carries an info string, so it cannot be this
      // fence's close — it's the start of a new fence. The current fence
      // never closes, so — same as the EOF case — report it as a best-effort
      // unclosed token (body spanning from its start to the reopen point)
      // rather than dropping it silently, then resume scanning from the
      // reopen marker so the new fence's content isn't swallowed into it.
      tokens.push({ lang, body: text.slice(bodyStart, close.index), hasNewlineAfterTag, closed: false });
      cursor = close.index;
      continue;
    }

    tokens.push({ lang, body: text.slice(bodyStart, close.index), hasNewlineAfterTag, closed: true });
    cursor = close.index + 3;
  }
  return tokens;
}

/**
 * Finds the next ``` marker at or after `from` and classifies it: a valid
 * close (no info string on its line) or a reopen (info string present, so it
 * can only be a new opening fence). Returns `null` if there is no more ```
 * anywhere in the rest of the text.
 */
function findClosingFence(text: string, from: number): { index: number; isReopen: boolean } | null {
  let searchFrom = from;
  while (true) {
    const idx = text.indexOf("```", searchFrom);
    if (idx === -1) {
      return null;
    }
    // A ``` that is not at the start of its line (CommonMark: at most 3
    // spaces of indentation) is body content, not a fence marker — most
    // commonly a JSON string value carrying an escaped "\n\n```ts" snippet.
    if (!isAtLineStart(text, idx)) {
      searchFrom = idx + 3;
      continue;
    }
    let lineEnd = text.indexOf("\n", idx + 3);
    if (lineEnd === -1) {
      lineEnd = text.length;
    }
    const restOfLine = text.slice(idx + 3, lineEnd).trim();
    if (restOfLine === "") {
      return { index: idx, isReopen: false };
    }
    return { index: idx, isReopen: true };
  }
}

function isAtLineStart(text: string, index: number): boolean {
  let cursor = index - 1;
  let indent = 0;
  while (cursor >= 0 && text[cursor] === " ") {
    indent += 1;
    cursor -= 1;
  }
  return indent <= 3 && (cursor < 0 || text[cursor] === "\n");
}

/**
 * Finds fenced ```json ... ``` (or plain ``` ... ```) code blocks and
 * returns their raw (trimmed) bodies.
 *
 * Blocks with a language tag other than "json" (or no tag) — e.g.
 * ```typescript — are skipped entirely: their content is never merged into
 * a neighboring candidate's body, and they never count as a JSON candidate
 * themselves.
 *
 * A ```json (or untagged) fence that never closes — either because the text
 * runs out (truncated output) or because the next ``` marker turns out to
 * carry an info string and reopen a new fence instead of closing this one —
 * is still included as a "best effort" candidate. Its raw body (everything
 * from the opening marker up to the end of text, or up to the reopen point)
 * is returned so that `extractJsonCandidates` will attempt to parse it and,
 * on failure, record it in `failures`. This keeps a funnel trace for
 * truncated/malformed LLM output instead of silently dropping it (matching
 * a valid, closed json fence that simply happens to contain invalid JSON).
 *
 * Known limitations (documented, not fixed by this function):
 *  - Fences using 4+ backticks (CommonMark allows longer fence runs) are not
 *    recognized; only exactly-``` (three backtick) markers are detected.
 *    Deliberately not fixed (issue #67): the tokenizer would have to track a
 *    per-fence run length and require the closing run to be at least as long,
 *    which reworks the same open/close/reopen state machine that fixtures 09
 *    and 11 pin — a real regression risk for a shape measured at 0
 *    occurrences in production review output. A 4-backtick block currently
 *    matches the leading ``` with an empty language tag and no newline after
 *    it, so the reporter's `requireNewline: true` path drops it and the
 *    funnel records candidateBlocks = 0 (no trace). Note this blind spot is
 *    genuinely unmitigated, not incidentally covered by issue #67's relaxed
 *    unfenced branch: that branch only fires when no fenced block is detected
 *    AND the trimmed message opens with '{' or '[', whereas such a message
 *    opens with a backtick — so it is rejected there too and still leaves no
 *    trace. If this shape ever shows up in the wild, fix it here rather than
 *    widening the caller's heuristics.
 *  - Only the *closing* marker is required to start its own line; an inline
 *    ``` appearing mid-sentence can still be misread as an *opening* fence.
 *    Closing markers inside a JSON string value (e.g. a comment body carrying
 *    "\n\n```ts\n…") are skipped, since JSON.stringify never puts a raw
 *    newline before them.
 *  - Two top-level JSON values concatenated with no separator inside a
 *    single fence body (e.g. `{"a":1}{"b":2}`) are treated as one candidate
 *    and counted as a single failed `JSON.parse`, not two candidates.
 */
export function extractFencedJsonBlocks(text: string, options: { requireNewline?: boolean } = {}): string[] {
  const { requireNewline = false } = options;
  const candidates: string[] = [];
  for (const token of tokenizeFences(text)) {
    if (requireNewline && !token.hasNewlineAfterTag) {
      continue;
    }
    const lang = token.lang.trim().toLowerCase();
    if (lang !== "" && lang !== "json") {
      continue;
    }
    const body = token.body.trim();
    if (body) {
      candidates.push(body);
    }
  }
  return candidates;
}

/**
 * Scans the whole text for top-level balanced `{...}` object literals
 * (string-aware, so braces inside string values don't affect depth).
 */
export function extractBalancedJsonObjects(text: string): string[] {
  const candidates: string[] = [];
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") {
      continue;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === "\"") {
          inString = false;
        }
        continue;
      }
      if (char === "\"") {
        inString = true;
        continue;
      }
      if (char === "{") {
        depth += 1;
      } else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          candidates.push(text.slice(start, index + 1));
          break;
        }
      }
    }
  }
  return candidates;
}

function parseJsonSafe(raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function truncateForFailure(raw: string): string {
  return raw.length > FAILURE_RAW_PREVIEW_LENGTH ? `${raw.slice(0, FAILURE_RAW_PREVIEW_LENGTH)}…` : raw;
}
