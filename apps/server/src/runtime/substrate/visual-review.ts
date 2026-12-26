import type { Task } from "@ci-agent/shared";
import { resolveVisualReview, visualReviewNote, type VisualReadAccess } from "../../review-visual-verification.ts";
import type { TaskStore } from "../../store.ts";

// Keep the decision with the claim across Worker recovery. A setting change
// must never swap an in-flight Actor template or restart a verified run.
export async function pinVisualReview(task: Task, owner: string, store: TaskStore, gitlab: VisualReadAccess | undefined,
  available: ((task: Task) => boolean) | undefined, signal: AbortSignal) {
  if (!["MR_UPDATED_REVIEW", "MR_ASSIGNED_REVIEW", "SLASH_REVIEW", "ISSUE_PLANNED_IMPLEMENTATION"].includes(task.trigger)) return { task };
  let current = task;
  let status = (task.payload as Record<string, unknown> | undefined)?.substrateVisualVerification;
  if (!status) {
    const decision = await resolveVisualReview(task, store, gitlab, candidate => Boolean(available?.({
      ...candidate, payload: { ...(candidate.payload as Record<string, unknown>), substrateVisualVerification: "enabled" },
    })), signal);
    status = decision.status;
    for (const [key, value] of [["substrateVisualVerificationTrigger", decision.trigger], ["substrateVisualVerification", status]] as const) {
      if (!value) continue;
      const saved = await store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: owner, key, value });
      if (!saved) throw new Error("Visual review lost the task claim");
      current = saved;
    }
    const note = visualReviewNote(decision.status);
    if (note) await store.addLog(task.id, "system", note);
  }
  const warning = status === "enabled" && available?.(current)
    ? "Report browser verification only when supported by successful browser operations. Mark checks that could not run as unverified."
    : undefined;
  return { task: current, warning };
}
