/**
 * Unified-diff reading for the profile harvest (project-profile-design
 * §2.2.9). GitLab's commit / compare APIs return each file's diff with three
 * lines of context, so the `-U0` parser the review view uses
 * (`parseLineMapping`) would read every context line as changed; this one
 * walks the hunk lines themselves.
 *
 * Pure: no GitLab, no store.
 */
import type { GitLabFileDiff } from "@ci-agent/gitlab";

export interface DiffLine {
  kind: " " | "-" | "+";
  text: string;
  /** Set for " " and "-". */
  oldLine?: number;
  /** Set for " " and "+". */
  newLine?: number;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

export function parseUnifiedDiff(diff: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  for (const raw of diff.split("\n")) {
    const header = HUNK_HEADER.exec(raw);
    if (header) {
      current = {
        oldStart: Number(header[1]),
        oldLines: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newLines: header[4] === undefined ? 1 : Number(header[4]),
        lines: [],
      };
      hunks.push(current);
      oldLine = current.oldStart;
      newLine = current.newStart;
      continue;
    }
    if (!current || raw.startsWith("\\")) continue;
    const oldDone = oldLine >= current.oldStart + current.oldLines;
    const newDone = newLine >= current.newStart + current.newLines;
    if (oldDone && newDone) continue;
    const kind = raw[0];
    if (kind === "+") {
      current.lines.push({ kind: "+", text: raw.slice(1), newLine });
      newLine += 1;
    } else if (kind === "-") {
      current.lines.push({ kind: "-", text: raw.slice(1), oldLine });
      oldLine += 1;
    } else if (kind === " " || raw === "") {
      // A blank context line can arrive without its leading space.
      current.lines.push({ kind: " ", text: raw.slice(1), oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    }
  }
  return hunks;
}

export interface AddedLine {
  line: number;
  text: string;
  /** The unchanged line right before this run of added lines, when the hunk shows one. */
  before?: string;
}

/** The lines a diff adds, numbered on the new side. */
export function addedLines(diff: string): AddedLine[] {
  const added: AddedLine[] = [];
  for (const hunk of parseUnifiedDiff(diff)) {
    let before: string | undefined;
    for (const line of hunk.lines) {
      if (line.kind === "+") {
        added.push({ line: line.newLine!, text: line.text, ...(before !== undefined ? { before } : {}) });
      } else if (line.kind === " ") {
        before = line.text;
      }
    }
  }
  return added;
}

/**
 * Whether old-side line `line` is gone from the new side: `false` = still
 * there (a context line, or outside every hunk), `true` = removed or rewritten.
 */
export function oldLineChanged(hunks: readonly DiffHunk[], line: number): boolean {
  for (const hunk of hunks) {
    for (const entry of hunk.lines) {
      if (entry.oldLine === line) return entry.kind === "-";
    }
  }
  return false;
}

/**
 * §2.2.9: did a finding's anchored line change between the review's head and
 * the MR's final head? `undefined` when the compare cannot tell (GitLab left
 * the file's diff out as too large).
 */
export function anchorChanged(diffs: readonly GitLabFileDiff[], path: string, line: number): boolean | undefined {
  const file = diffs.find((entry) => entry.old_path === path);
  if (!file) return false;
  if (file.deleted_file) return true;
  if (!file.diff) {
    // A pure rename carries no diff and keeps every line.
    return file.renamed_file && !file.too_large && !file.collapsed ? false : undefined;
  }
  return oldLineChanged(parseUnifiedDiff(file.diff), line);
}
