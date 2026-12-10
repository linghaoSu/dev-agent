import { useEffect, useState } from "react";
import { Layers } from "lucide-react";
import type { MergeRequestReviewViewRef, ReviewViewStatus, TaskGroupRowReviewView } from "@ci-agent/shared";

import { fetchMergeRequestReviewView, type Task } from "../api.ts";
import type { ReviewViewChildTask } from "../task-groups.ts";
import { compareHref } from "../views/review/compare.ts";
import { hasReviewViewEntry, reviewViewStatusLabel } from "../views/review/model.ts";

type ReviewShortcut = { href: string; status?: string; label?: string };

function ReviewViewShortcut({ href, status, label = "审查视图" }: ReviewShortcut) {
  const statusText = status ? reviewViewStatusLabel(status as ReviewViewStatus) : undefined;
  const description = statusText ? `${label} · ${statusText}` : label;
  return (
    <a aria-label={description} className="text-button detail-review-action" href={href}
      rel="noreferrer" target="_blank" title={description}>
      <Layers aria-hidden="true" size={13} />
      <span>{label}</span>
      {statusText ? <span aria-hidden="true" className="detail-review-status">{statusText}</span> : null}
    </a>
  );
}

function recordedReviewShortcut(task: Task, view?: TaskGroupRowReviewView, child?: ReviewViewChildTask): ReviewShortcut | undefined {
  if (task.trigger === "MR_REVIEW_VIEW_COMPARE") {
    const { fromViewId, toViewId } = (task.payload as {
      reviewViewCompare?: { fromViewId?: unknown; toViewId?: unknown };
    } | undefined)?.reviewViewCompare ?? {};
    if (typeof fromViewId !== "string" || !fromViewId || typeof toViewId !== "string" || !toViewId) return;
    return { href: compareHref(toViewId, fromViewId), label: "版本对比", status: child?.status };
  }
  if (task.trigger === "MR_REVIEW_VIEW") {
    const recordedId = (task.payload as { reviewView?: { viewId?: unknown } } | undefined)?.reviewView?.viewId;
    const matched = view?.viewTaskId === task.id ? view : undefined;
    const id = child?.viewId ?? (typeof recordedId === "string" ? recordedId : matched?.viewId);
    if (!id) return;
    return { href: `/reviews/${encodeURIComponent(id)}`, status: child?.status ?? (view?.viewId === id ? view.status : undefined) };
  }
  if (hasReviewViewEntry(task) && view?.viewId) {
    return { href: `/reviews/${encodeURIComponent(view.viewId)}`, status: view.status };
  }
}

export function ReviewViewAction({ task, view, child }: {
  task: Task;
  view?: TaskGroupRowReviewView;
  child?: ReviewViewChildTask;
}) {
  const recorded = recordedReviewShortcut(task, view, child);
  if (recorded) return <ReviewViewShortcut {...recorded} />;
  if (task.trigger === "MR_REVIEW_VIEW" || !hasReviewViewEntry(task) || !task.mergeRequest || !task.headSha) return null;
  return (
    <ReviewViewLink
      generation={task.generation ?? 1}
      headSha={task.headSha}
      key={`${task.id}:${task.generation}:${task.headSha}`}
      mergeRequestIid={task.mergeRequest.iid}
      projectId={task.project.id}
      refreshKey={task.status}
    />
  );
}

/**
 * "审查视图" entry for a review task (docs/design/review-view-design.md §2.4,
 * §7): the task revision's view and its status. Nothing renders while there is
 * no view (404) or the lookup fails — the entry is a shortcut, not a status.
 */
function ReviewViewLink({ projectId, mergeRequestIid, generation, headSha, refreshKey }: {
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
  return <ReviewViewShortcut href={`/reviews/${encodeURIComponent(ref.id)}`} status={ref.status} />;
}
