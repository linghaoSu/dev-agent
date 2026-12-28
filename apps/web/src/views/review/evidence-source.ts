/**
 * §18.14.9 a `source` evidence's code: the lines it cites at the view's head,
 * with context, coloured by the diff where the file is in it. Pure helpers
 * for the hover preview and the code dialog (`EvidenceCode.tsx`).
 */
import type { DiffHunk, DiffLine, ReviewViewDefinitionSource, ReviewViewHoverFile, ReviewViewLookupAnchor, ReviewViewLookupResponse, SourceEvidence, VerifiedEvidence } from "@ci-agent/shared";

/** Lines of context the hover preview shows either side of the cited range. */
export const PREVIEW_CONTEXT = 3;
/** Cited lines the hover preview shows at most; the rest is「另 N 行」. */
export const PREVIEW_MAX_CITED = 10;
/** Lines one「向上 / 向下展开」 reads. */
export const EXPAND_STEP = 20;

export type SourceEvidenceEntry = Extract<VerifiedEvidence, { kind: "source" }>;

export function isSourceEvidence(evidence: VerifiedEvidence | undefined | null): evidence is SourceEvidenceEntry {
  return evidence?.kind === "source";
}

/** The cited range, `endLine` defaulting to `startLine` (and never before it). */
export function citedRange(evidence: Pick<SourceEvidence, "startLine" | "endLine">): { start: number; end: number } {
  const end = evidence.endLine !== undefined && evidence.endLine >= evidence.startLine ? evidence.endLine : evidence.startLine;
  return { start: evidence.startLine, end };
}

export interface EvidenceRow {
  kind: "add" | "del" | "context";
  /** Absent on a deleted line. */
  newLine?: number;
  /** Absent on an added line; outside every hunk, derived from the hunks before it. */
  oldLine?: number;
  text: string;
  /** Index into `source.lines` (new-side rows), for the syntax colours. */
  index?: number;
  /** Inside the cited range: the bar and the light band. */
  cited: boolean;
}

/**
 * The rows of `source` (new side) with the diff of `hunks` laid over them:
 * added lines marked, deleted lines put back where the hunk has them (before
 * the next new-side line), old line numbers on every other line. Without
 * `hunks` (a file outside the diff) every row is plain context with no old number.
 */
export function evidenceRows(source: Pick<ReviewViewDefinitionSource, "start" | "lines"> & { totalLines?: number | undefined }, cited: { start: number; end: number }, hunks: readonly DiffHunk[] | null, includeDeleted = true): EvidenceRow[] {
  const added = new Set<number>();
  const oldOf = new Map<number, number>();
  const deletedBefore = new Map<number, DiffLine[]>();
  if (hunks) {
    for (const hunk of hunks) {
      let pending: DiffLine[] = [];
      for (const line of hunk.lines ?? []) {
        if (line.kind === "del") {
          if (includeDeleted) pending.push(line);
          continue;
        }
        if (line.newLine === undefined) continue;
        if (line.kind === "add") added.add(line.newLine);
        else if (line.oldLine !== undefined) oldOf.set(line.newLine, line.oldLine);
        if (pending.length > 0) {
          deletedBefore.set(line.newLine, [...(deletedBefore.get(line.newLine) ?? []), ...pending]);
          pending = [];
        }
      }
      // Deleted lines ending a hunk sit before the line after it.
      if (pending.length > 0) {
        const after = hunk.newStart + hunk.newLines;
        deletedBefore.set(after, [...(deletedBefore.get(after) ?? []), ...pending]);
      }
    }
  }
  const oldLine = (line: number): number | undefined => {
    if (!hunks) return undefined;
    const known = oldOf.get(line);
    if (known !== undefined) return known;
    if (added.has(line)) return undefined;
    // Outside every hunk: shifted by what the hunks above it added and removed.
    let shift = 0;
    for (const hunk of hunks) if (hunk.newStart + hunk.newLines <= line) shift += hunk.oldLines - hunk.newLines;
    return line + shift;
  };
  const isCited = (line: number) => line >= cited.start && line <= cited.end;
  const rows: EvidenceRow[] = [];
  source.lines.forEach((text, index) => {
    const line = source.start + index;
    for (const del of deletedBefore.get(line) ?? []) {
      // A deletion inside the cited range (not the one before its first line) is part of it.
      rows.push({ kind: "del", ...(del.oldLine !== undefined ? { oldLine: del.oldLine } : {}), text: del.text, cited: line > cited.start && line <= cited.end });
    }
    const old = oldLine(line);
    rows.push({ kind: added.has(line) ? "add" : "context", newLine: line, ...(old !== undefined ? { oldLine: old } : {}), text, index, cited: isCited(line) });
  });
  // Lines deleted at the file's end sit before a line that does not exist: shown once the window reaches the end.
  const after = source.start + source.lines.length;
  if (source.totalLines !== undefined && after > source.totalLines) {
    for (const del of deletedBefore.get(after) ?? []) {
      rows.push({ kind: "del", ...(del.oldLine !== undefined ? { oldLine: del.oldLine } : {}), text: del.text, cited: after > cited.start && after <= cited.end });
    }
  }
  return rows;
}

/** How many of `rows` are added lines within the cited range (「diff 内 · 新增 N 行」). */
export function citedAdditions(rows: readonly EvidenceRow[]): number {
  return rows.filter((row) => row.cited && row.kind === "add").length;
}

/**
 * The hover preview's slice: the cited range with `PREVIEW_CONTEXT` lines
 * either side, the cited part cut at `PREVIEW_MAX_CITED` lines (`hidden`
 * counts the cited lines left out; the trailing context is dropped with them).
 */
export function previewRows(rows: readonly EvidenceRow[], cited: { start: number; end: number }): { rows: EvidenceRow[]; hidden: number } {
  const lastShown = Math.min(cited.end, cited.start + PREVIEW_MAX_CITED - 1);
  const hidden = cited.end - lastShown;
  const from = cited.start - PREVIEW_CONTEXT;
  const to = hidden > 0 ? lastShown : cited.end + PREVIEW_CONTEXT;
  const kept: EvidenceRow[] = [];
  let line = -Infinity;
  for (const row of rows) {
    if (row.newLine !== undefined) line = row.newLine;
    // A deleted row goes with the new-side line after it.
    const at = row.newLine ?? nextNewLine(rows, row) ?? line;
    if (at >= from && at <= to) kept.push(row);
  }
  return { rows: kept, hidden };
}

function nextNewLine(rows: readonly EvidenceRow[], row: EvidenceRow): number | undefined {
  for (let index = rows.indexOf(row) + 1; index < rows.length; index += 1) {
    const line = rows[index]!.newLine;
    if (line !== undefined) return line;
  }
  return undefined;
}

/** The lines one「向上 / 向下展开」 reads, or null at the file's edge. */
export function expandRange(source: Pick<ReviewViewDefinitionSource, "start" | "end" | "totalLines">, direction: "up" | "down"): { start: number; end: number } | null {
  if (direction === "up") return source.start > 1 ? { start: Math.max(1, source.start - EXPAND_STEP), end: source.start - 1 } : null;
  const total = source.totalLines ?? source.end;
  return source.end < total ? { start: source.end + 1, end: Math.min(total, source.end + EXPAND_STEP) } : null;
}

/** `path:起-止`, what the copy button copies. */
export function citedPath(evidence: Pick<SourceEvidence, "path" | "startLine" | "endLine">): string {
  const { start, end } = citedRange(evidence);
  return start === end ? `${evidence.path}:${start}` : `${evidence.path}:${start}-${end}`;
}

/**
 * The evidence the dialog steps through with ← / →: the source evidence among
 * `ids` (the group it was opened from, in order), each once; the opened one
 * alone when it is not among them.
 */
export function evidenceGroup(ids: readonly string[], opened: string, kindOf: (id: string) => string | undefined): string[] {
  const seen = new Set<string>();
  const group = ids.filter((id) => kindOf(id) === "source" && !seen.has(id) && (seen.add(id), true));
  return group.includes(opened) ? group : [opened];
}

/** The ids of the evidence triggers in the group around `trigger` (`[data-evidence-group]`, else its parent), in order. */
export function groupIdsAround(trigger: Element | null): string[] {
  const host = trigger?.closest("[data-evidence-group]") ?? trigger?.parentElement ?? null;
  if (!host) return [];
  return [...host.querySelectorAll<HTMLElement>("[data-evidence-id]")].map((element) => element.dataset.evidenceId!).filter(Boolean);
}

// ---------------------------------------------------------------------------
// §18.14.9 words in the dialog: the view's stored slice first, the lookup session otherwise
// ---------------------------------------------------------------------------

/** The dialog's own anchor for the evidence's file: the slice answers there first, the server's `at` after. */
export const EVIDENCE_ANCHOR_PREFIX = "evidence|";
/** A stored token's definition (or a symbol's), as a lookup anchor string: the server takes it as `{ token: … }`. */
const TOKEN_ANCHOR_PREFIX = "tok|";

export function tokenAnchor(fileId: string, token: number, symbol?: string): string {
  return `${TOKEN_ANCHOR_PREFIX}${fileId}|${token}|${symbol ?? ""}`;
}

/** The server's form of an anchor string: `tok|…` back to a stored token's, anything else as issued. */
export function serverAnchor(at: string): ReviewViewLookupAnchor {
  if (!at.startsWith(TOKEN_ANCHOR_PREFIX)) return { lookup: at };
  const [fileId = "", token = "", symbol = ""] = at.slice(TOKEN_ANCHOR_PREFIX.length).split("|");
  return { token: { fileId, side: "new", token: Number(token), ...(symbol ? { symbol } : {}) } };
}

/**
 * The stored slice's card for the word at `line`:`col` (1-based, new side) of
 * the diff file `fileId`, in the lookup answer's shape — the token, the
 * drill-down table, anchors to open its definition and each symbol's, and its
 * component docs; null when no stored token covers the word.
 */
export function sliceAnswer(slice: Pick<ReviewViewHoverFile, "tokens" | "symbols" | "componentDocs">, fileId: string, line: number, col: number): (ReviewViewLookupResponse & { status: "ready" }) & { stored: true } | null {
  const index = slice.tokens.findIndex((token) => token.line === line && col >= token.col && col < token.col + token.len);
  const token = index >= 0 ? slice.tokens[index] : undefined;
  if (!token) return null;
  const symbols = slice.symbols ?? {};
  const symbolAt: Record<string, string> = {};
  for (const [id, symbol] of Object.entries(symbols)) {
    if (symbol.def && symbol.def.side !== "base" && !id.startsWith("b")) symbolAt[id] = tokenAnchor(fileId, index, id);
  }
  const docKeys = [token.component?.doc, token.member?.doc].filter((key): key is string => Boolean(key));
  const componentDocs = Object.fromEntries(docKeys.flatMap((key) => (slice.componentDocs?.[key] ? [[key, slice.componentDocs[key]]] : [])));
  return {
    status: "ready",
    token,
    stored: true,
    ...(Object.keys(symbols).length ? { symbols } : {}),
    ...(token.def && token.def.side !== "base" ? { defAt: tokenAnchor(fileId, index) } : {}),
    ...(Object.keys(symbolAt).length ? { symbolAt } : {}),
    ...(Object.keys(componentDocs).length ? { componentDocs } : {}),
  };
}
