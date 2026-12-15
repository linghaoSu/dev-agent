import type { Task } from "@ci-agent/shared";
import { hasBrowserVideo, resolveBrowserTaskArtifactDir } from "../browser-artifacts.ts";
import { browserTaskArtifactDirCandidates } from "../runner-options.ts";

// Only operator DTOs for already-authorized, visible runs enter this projection.
// Coalesce concurrent tabs and bound both cache size and page-level I/O.
export function taskRecordingProjection(browserArtifactRoot?: string) {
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
