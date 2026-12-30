import assert from "node:assert/strict";
import type { Task } from "../../../packages/shared/src/types.ts";
import { visualReviewSnapshot } from "../../../apps/server/src/http/task-detail.ts";
import { resolveVisualReview, reviewBrowserOffAtClaim } from "../../../apps/server/src/review-visual-verification.ts";
import { pinVisualReview } from "../../../apps/server/src/runtime/substrate/visual-review.ts";
import type { TaskStore } from "../../../apps/server/src/store.ts";

// The project setting was disabled during the live preview. The follow-up
// reviews exercise task claims and launch decisions without new browsers.
export async function verifyNextBrowserClaims(store: TaskStore, id: string, backend: "docker" | "substrate") {
  const previous = await store.getTask(id);
  assert(previous?.status === "COMPLETED" && previous.mergeRequest && previous.headSha);
  const { project, mergeRequest, headSha } = previous;
  const native = backend === "substrate";
  assert.equal((await store.getProjectSettings(project.id)).reviewVisualVerification, false);
  assert.deepEqual(visualReviewSnapshot(previous, native), {
    substrateVisualVerification: "enabled", substrateVisualVerificationTrigger: native ? "mrLabels" : "all",
  });

  const create = (offset: number) => store.createTask({ project, headSha, agent: "codex", trigger: "SLASH_REVIEW",
    mergeRequest: { ...mergeRequest, iid: mergeRequest.iid + offset }, command: { kind: "review", scope: "diff" }, payload: {} });
  async function claim(task: Task) {
    const claimed = await store.claimProcessTask({
      taskId: task.id, runOwner: task.id, workerPhase: "PREPARING", substrateReview: native,
      now: new Date().toISOString(), claimUntil: new Date(Date.now() + 60_000).toISOString(),
      reviewBrowserOff: await reviewBrowserOffAtClaim(store, task),
    });
    assert(claimed);
    return claimed;
  }
  const gitlab = { getMergeRequest: async (_project: number | string, iid: number) => ({
    iid, state: "opened", source_project_id: project.id, target_project_id: project.id, sha: headSha, labels: ["visual-verify"],
  }) };
  const signal = new AbortController().signal;
  async function decision(task: Task) {
    if (!native) return (await resolveVisualReview(task, store, gitlab, () => true, signal, true)).status;
    const pinned = await pinVisualReview(task, task.id, store, gitlab, () => true, signal);
    const snapshot = visualReviewSnapshot(pinned.task);
    assert("substrateVisualVerification" in snapshot);
    return snapshot.substrateVisualVerification;
  }

  const disabled = await claim(await create(1));
  const pending = await create(2);
  assert.equal(pending.status, "PENDING");
  await store.updateProjectSettings(project.id, { reviewVisualVerification: true });
  const queued = await claim(pending);
  const fresh = await claim(await create(3));
  try {
    assert.equal(await decision(disabled), "off");
    assert.equal(await decision(queued), "enabled");
    assert.equal(await decision(fresh), "enabled");
  } finally {
    for (const task of [disabled, queued, fresh]) {
      await store.updateTask(task.id, { status: "CANCELLED", runOwner: undefined, runClaimUntil: undefined, workerPhase: undefined });
    }
  }
  console.log(backend + " MR browser switch verified at claim (claimed=off pending=enabled new=enabled)");
}
