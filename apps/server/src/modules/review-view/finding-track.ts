import type { ReviewViewFindingFate, ReviewViewFindingTrack } from "@ci-agent/shared";

import type { ReviewComment } from "../../reporter.ts";
import { matchFindings, type LineMapper } from "./incremental.ts";
import { mappedRange } from "./lineage.ts";

/**
 * docs/design/review-view-design.md §19.6.1: each located finding of the
 * previous review, judged against this head without spending a token —
 * still reported (in place or moved), maybe resolved (its line changed and
 * this review does not report it), or not reported again (the code is as it
 * was: review often reports only new problems, so this is not「resolved」).
 */
export function trackPreviousFindings(input: {
  previous: { viewId: string; headSha: string; findings: readonly ReviewComment[]; noteUrls?: ReadonlyMap<number, string> };
  current: readonly ReviewComment[];
  /** previous head → this head; undefined (the previous head is gone) maps nothing. */
  mapper: LineMapper | undefined;
}): ReviewViewFindingTrack {
  const { previous, current, mapper } = input;
  // A renamed file: the previous finding is matched under the path it has now (!253 review).
  const renamed = previous.findings.map((finding) =>
    finding.location && mapper ? { ...finding, location: { ...finding.location, path: mapper.mapPath(finding.location.path) ?? finding.location.path } } : finding);
  const pairs = matchFindings(renamed, [...current]);
  const items: ReviewViewFindingTrack["items"] = [];
  previous.findings.forEach((finding, index) => {
    const was = finding.location;
    if (!was) return;
    const matched = pairs.get(index);
    const mapped = mapper?.mapLine(was.path, was.line);
    let fate: ReviewViewFindingFate;
    let at: { path: string; line: number } | undefined;
    if (matched !== undefined) {
      const now = current[matched]!.location;
      at = now ?? mapped;
      // Moved: reported again, but not where its old line went (or, that line gone, not where it was).
      const expected = mapped ?? was;
      fate = now && (now.path !== expected.path || now.line !== expected.line) ? "moved" : "persists";
    } else if (mapped) {
      fate = "not_reported";
      at = mapped;
    } else {
      fate = "maybe_resolved";
      const region = mapper ? mappedRange(mapper, was.path, [was.line, was.line]) : undefined;
      if (region && region.range[0] < Number.MAX_SAFE_INTEGER) at = { path: region.path, line: Math.max(1, region.range[0]) };
    }
    const noteUrl = previous.noteUrls?.get(index);
    items.push({
      title: finding.title ?? finding.body.split("\n")[0]!.slice(0, 120),
      ...(finding.severity !== undefined ? { severity: finding.severity } : {}),
      ...(finding.category !== undefined ? { category: finding.category } : {}),
      excerpt: finding.body.slice(0, 300),
      was,
      ...(at ? { at } : {}),
      fate,
      ...(noteUrl ? { noteUrl } : {}),
    });
  });
  return { fromViewId: previous.viewId, fromHeadSha: previous.headSha, items };
}
