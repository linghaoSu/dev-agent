/**
 * §18.8.22 the hover card's change badge:「本次新增 / 本次修改 / 本次删除」for
 * where a symbol is defined, read off this MR's diff. Anything else — an
 * unchanged definition, a dependency's, one in a file outside the diff, or one
 * whose hunk lines are not here to tell — gets no badge at all.
 *
 * Always the whole MR (`baseSha → headSha`), also in a comparison: the hover
 * index's `def` lines are on the view's head (or base, `side: "base"`), so
 * only the MR's own diff maps them line for line.
 */

import type { DiffFile, DiffHunk, ReviewViewHoverDef } from "@ci-agent/shared";

export type DefChange = "added" | "modified" | "deleted";

export const DEF_CHANGE_LABEL: Readonly<Record<DefChange, string>> = {
  added: "本次新增",
  modified: "本次修改",
  deleted: "本次删除",
};

type ChangeFile = Pick<DiffFile, "fileId" | "oldPath" | "newPath" | "change" | "hunks">;

/** The diff file a def is in: by its `fileId`, else by its path on its own side. */
function fileOf(def: ReviewViewHoverDef, files: readonly ChangeFile[], base: boolean): ChangeFile | undefined {
  if (def.fileId) {
    const byId = files.find((file) => file.fileId === def.fileId);
    if (byId) return byId;
  }
  if (!def.path) return undefined;
  return files.find((file) => (base ? file.oldPath : file.newPath) === def.path);
}

/** The declaration's lines: its range when the extractor gave one that holds `line`, else the declaration line alone. */
export function defLines(def: Pick<ReviewViewHoverDef, "line" | "startLine" | "endLine">): { start: number; end: number } {
  const start = def.startLine ?? def.line;
  const end = def.endLine ?? def.line;
  return start <= def.line && def.line <= end ? { start, end } : { start: def.line, end: def.line };
}

/**
 * Counts, over `[start, end]` on one side of the file (`own`: new for a head
 * def, old for a base def), the lines changed on that side (`add`, or `del`
 * on the base side) and whether the other side changed inside the range (a
 * deletion between two head lines of a function body). `unknown`: a hunk the
 * range touches has no lines here (§13.4 omitted, not loaded) and is not a
 * pure insertion / removal.
 */
function scan(file: ChangeFile, start: number, end: number, base: boolean): { changed: number; inner: boolean; unknown: boolean } {
  let changed = 0;
  let inner = false;
  let unknown = false;
  const own = base ? "del" : "add";
  for (const hunk of file.hunks) {
    const first = base ? hunk.oldStart : hunk.newStart;
    const count = base ? hunk.oldLines : hunk.newLines;
    // The hunk's own-side lines, and the position one past them (where trailing other-side lines sit).
    const last = first + count - 1;
    if (last < start - 1 || first > end + 1) continue;
    const lines = hunk.lines ?? [];
    if (lines.length === 0) {
      const otherCount = base ? hunk.newLines : hunk.oldLines;
      // A pure insertion (removal) is all own-side changes; anything else cannot be told without its lines.
      if (otherCount === 0) changed += Math.max(0, Math.min(end, last) - Math.max(start, first) + 1);
      else if (last >= start && first <= end) unknown = true;
      continue;
    }
    for (const [position, line] of lines.entries()) {
      const at = base ? line.oldLine : line.newLine;
      if (line.kind === own) {
        if (at !== undefined && at >= start && at <= end) changed += 1;
        continue;
      }
      if (line.kind === "context") continue;
      // An other-side line sits just before the next own-side line; inside when that line is past `start` and within the range.
      const next = nextOwnLine(lines, position, base) ?? first + count;
      if (next > start && next <= end) inner = true;
    }
  }
  return { changed, inner, unknown };
}

function nextOwnLine(lines: NonNullable<DiffHunk["lines"]>, from: number, base: boolean): number | undefined {
  for (let position = from + 1; position < lines.length; position += 1) {
    const at = base ? lines[position]!.oldLine : lines[position]!.newLine;
    if (at !== undefined) return at;
  }
  return undefined;
}

/**
 * The badge for a def against the MR's files (lines as far as they are here):
 *
 *   - head def: an added file, or every line of the range added → `added`;
 *     some line added, or a deletion inside the range → `modified`;
 *   - base def (`side: "base"`, a deleted line's symbol): a deleted file, or
 *     every line of the range deleted (gone from the head) → `deleted`; some
 *     deleted or an insertion inside the range (it lives on, changed) → `modified`;
 *     A wholly deleted range whose `name` an added line of the same file
 *     still has (a declaration rewritten in place) is `modified`, not gone;
 *   - otherwise, or when the lines cannot tell → null.
 */
export function defChange(def: ReviewViewHoverDef | undefined, files: readonly ChangeFile[], name?: string): DefChange | null {
  if (!def || def.external || !(def.line > 0)) return null;
  const base = def.side === "base";
  const file = fileOf(def, files, base);
  if (!file) return null;
  if (!base && file.change === "added") return "added";
  if (base && file.change === "deleted") return "deleted";
  if (def.module) return "modified";
  const { start, end } = defLines(def);
  const { changed, inner, unknown } = scan(file, start, end, base);
  if (unknown) return null;
  if (changed === end - start + 1) {
    if (!base) return "added";
    // Gone from the head only if no added line of the file names it again: a rewritten declaration lives on.
    return name && addedLineNames(file, name) ? "modified" : "deleted";
  }
  if (changed > 0 || inner) return "modified";
  return null;
}

/** Whether an added line of `file` has `name` as a whole word. */
function addedLineNames(file: ChangeFile, name: string): boolean {
  const word = new RegExp(`(^|[^\\w$])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\w$])`);
  return file.hunks.some((hunk) => (hunk.lines ?? []).some((line) => line.kind === "add" && word.test(line.text)));
}
