import { useEffect, useState } from "react";
import { Layers } from "lucide-react";
import type { MergeRequestReviewViewRef } from "@ci-agent/shared";

import { fetchMergeRequestReviewView } from "../api.ts";
import { reviewViewStatusLabel } from "../views/review/model.ts";

/**
 * "审查视图" entry for a review task (docs/design/review-view-design.md §2.4,
 * §7): the MR's current view and its status. Nothing renders while there is
 * no view (404) or the lookup fails — the entry is a shortcut, not a status.
 */
export function ReviewViewLink({ projectId, mergeRequestIid, refreshKey }: { projectId: number; mergeRequestIid: number; refreshKey: string }) {
  const [ref, setRef] = useState<MergeRequestReviewViewRef | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchMergeRequestReviewView(projectId, mergeRequestIid)
      .then((next) => {
        if (!cancelled) setRef(next);
      })
      .catch(() => {
        if (!cancelled) setRef(null);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, mergeRequestIid, refreshKey]);

  if (!ref) return null;
  return (
    <a href={`/reviews/${encodeURIComponent(ref.id)}`} rel="noreferrer" target="_blank">
      <Layers size={13} />
      审查视图 · {reviewViewStatusLabel(ref.status)}
    </a>
  );
}
