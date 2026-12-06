import { useEffect, useState } from "react";
import { Layers } from "lucide-react";
import type { MergeRequestReviewViewRef } from "@ci-agent/shared";

import { fetchMergeRequestReviewView } from "../api.ts";
import { reviewViewStatusLabel } from "../views/review/model.ts";

/**
 * "审查视图" entry for a review task (docs/design/review-view-design.md §2.4,
 * §7): the task revision's view and its status. Nothing renders while there is
 * no view (404) or the lookup fails — the entry is a shortcut, not a status.
 */
export function ReviewViewLink({ projectId, mergeRequestIid, generation, headSha, refreshKey }: {
  projectId: number;
  mergeRequestIid: number;
  generation: number;
  headSha: string;
  refreshKey: string;
}) {
  const [ref, setRef] = useState<MergeRequestReviewViewRef | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchMergeRequestReviewView(projectId, mergeRequestIid, { generation, headSha })
      .then((next) => {
        if (!cancelled) setRef(next);
      })
      .catch(() => {
        if (!cancelled) setRef(null);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, mergeRequestIid, generation, headSha, refreshKey]);

  if (!ref) return null;
  return (
    <a href={`/reviews/${encodeURIComponent(ref.id)}`} rel="noreferrer" target="_blank">
      <Layers size={13} />
      审查视图 · {reviewViewStatusLabel(ref.status)}
    </a>
  );
}
