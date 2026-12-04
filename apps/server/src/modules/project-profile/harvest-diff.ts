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

import { parseUnifiedDiff, type DiffHunk } from "../../gitlab-unified-diff.ts";
export { parseUnifiedDiff, type DiffHunk, type DiffLine } from "../../gitlab-unified-diff.ts";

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
