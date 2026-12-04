import type { DiffSnapshot, ProfileFilteredFinding, ReviewViewProfileFiltered } from "@ci-agent/shared";

import { filePath } from "./model.ts";
import { filesSearch } from "./navigation.ts";

export {
  filteredDotTitle,
  filteredFindingBlobUrl,
  filteredLocation,
  filteredMeta,
  filteredSampleText,
  pendingFilteredCount,
  similarityText,
} from "../../components/profile-filtered-shared.ts";

/**
 * project-profile-design §2.2.10 方案 A on the console side: the findings
 * the project profile kept off GitLab — a collapsed section at the foot of
 * the sidebar, and a grey dot beside each line one of them was on. Pure
 * helpers; the components are in `ProfileFilteredViews.tsx`.
 */

/** Filtered findings by `path\0line` (new side). Restored ones are on GitLab now and get no dot. */
export function indexProfileFiltered(filtered: ReviewViewProfileFiltered | undefined): ReadonlyMap<string, ProfileFilteredFinding[]> | undefined {
  const pending = filtered?.findings.filter((finding) => !finding.overriddenBy && finding.path && finding.line !== undefined) ?? [];
  if (pending.length === 0) return undefined;
  const byLine = new Map<string, ProfileFilteredFinding[]>();
  for (const finding of pending) {
    const key = `${finding.path}\0${finding.line}`;
    byLine.set(key, [...(byLine.get(key) ?? []), finding]);
  }
  return byLine;
}






/** Where clicking a filtered finding goes: its file (and the hunk holding its line) in the file view. */
export function filteredFindingHref(finding: Pick<ProfileFilteredFinding, "path" | "line">, diff: Pick<DiffSnapshot, "files"> | undefined): string | undefined {
  if (!finding.path || !diff) return undefined;
  const file = diff.files.find((candidate) => filePath(candidate) === finding.path || candidate.newPath === finding.path);
  if (!file) return undefined;
  const hunk = finding.line === undefined
    ? undefined
    : file.hunks.find((candidate) => (candidate.lines ?? []).some((line) => line.newLine === finding.line))
      ?? file.hunks.find((candidate) => finding.line! >= candidate.newStart && finding.line! < candidate.newStart + candidate.newLines);
  return filesSearch(file.fileId, hunk?.hunkId ?? null);
}

