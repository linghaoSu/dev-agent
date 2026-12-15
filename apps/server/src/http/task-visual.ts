import type { Task } from "@ci-agent/shared";
import { hasBrowserVideo, resolveBrowserTaskArtifactDir } from "../browser-artifacts.ts";
import { browserTaskArtifactDirCandidates } from "../runner-options.ts";
import { isPinnedSubstrateReview } from "../runner-route.ts";

// Expose only the frozen decision and category. The triggering text and rules
// stay out of this projection, even if a task includes extra payload fields.
export function visualReviewSnapshot(task: Pick<Task, "trigger" | "payload">) {
  const directIssue = task.trigger === "ISSUE_PLANNED_IMPLEMENTATION";
  if (!directIssue && !["SLASH_REVIEW", "MR_ASSIGNED_REVIEW", "MR_UPDATED_REVIEW"].includes(task.trigger)) return {};
  const payload = task.payload as Record<string, unknown> | undefined;
  const status = payload?.substrateVisualVerification;
  const trigger = payload?.substrateVisualVerificationTrigger;
  if (status !== "off" && status !== "settings-error" && status !== "unmatched" &&
    status !== "enabled" && status !== "unavailable") return {};
  const known = directIssue ? trigger === "issueLabels" : trigger === "promptKeywords" || trigger === "mrKeywords" || trigger === "mrLabels" ||
    trigger === "issueLabels" || trigger === "all";
  return { substrateVisualVerification: status,
    ...(known && (status === "enabled" || status === "unavailable") && { substrateVisualVerificationTrigger: trigger }) };
}

export function taskVisualFields(task: Task) {
  return isPinnedSubstrateReview(task) && task.status !== "PENDING" ? visualReviewSnapshot(task) : {};
}

// Only operator DTOs for already-authorized, visible runs enter this projection.
// Coalesce concurrent tabs and bound both cache size and page-level I/O.
export function taskListVisualProjection(browserArtifactRoot?: string) {
  const cache = new Map<string, { expires: number; hit: Promise<boolean> }>();
  function probe(task: Task) {
    const candidates = browserTaskArtifactDirCandidates(task, { browserArtifactRoot });
    const key = JSON.stringify(candidates);
    const cached = cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.hit;
    cache.delete(key);
    if (cache.size >= 2048) cache.delete(cache.keys().next().value!);
    const hit = resolveBrowserTaskArtifactDir(candidates)
      .then(dir => dir ? hasBrowserVideo(dir) : false).catch(() => false);
    cache.set(key, { hit, expires: Date.now() + 3_000 });
    return hit;
  }
  return async function project(tasks: Task[]) {
    for (const task of tasks) Object.assign(task, taskVisualFields(task));
    if (!browserArtifactRoot) return;
    const queue = tasks.filter(task => task.status !== "RUNNING" && task.status !== "PENDING");
    if (!queue.length) return;
    let accepting = true;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>(done => { timer = setTimeout(done, 250); });
    let next = 0;
    async function worker() {
      while (accepting && next < queue.length) {
        const task = queue[next++];
        if (await probe(task) && accepting) Object.assign(task, { hasPlayableRecording: true });
      }
    }
    try {
      await Promise.race([deadline, Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker))]);
    } finally {
      // Slow reads may finish in the cache but cannot mutate an already returned DTO.
      accepting = false;
      clearTimeout(timer);
    }
  };
}
